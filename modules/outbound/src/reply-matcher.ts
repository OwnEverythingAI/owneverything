import {
  EmailAddress,
  type OutboundReplyClassification,
  type OutboundReplyMatchKind,
} from "@owneverything/contracts";

export const CONSUMER_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "yahoo.co.uk",
  "yahoo.ca",
  "yahoo.fr",
  "yahoo.de",
  "yahoo.es",
  "yahoo.it",
  "yahoo.co.jp",
  "yahoo.com.au",
  "ymail.com",
  "rocketmail.com",
  "outlook.com",
  "outlook.co.uk",
  "outlook.fr",
  "outlook.de",
  "hotmail.com",
  "hotmail.co.uk",
  "hotmail.fr",
  "hotmail.de",
  "hotmail.es",
  "live.com",
  "live.co.uk",
  "msn.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "proton.me",
  "proton.ch",
  "protonmail.com",
  "protonmail.ch",
  "pm.me",
  "tuta.com",
  "tuta.io",
  "tutanota.com",
  "tutanota.de",
  "fastmail.com",
  "zoho.com",
  "zohomail.com",
  "gmx.com",
  "gmx.de",
  "gmx.net",
  "gmx.at",
  "gmx.ch",
  "web.de",
  "mail.com",
  "mail.ru",
  "hey.com",
  "privaterelay.appleid.com",
  "duck.com",
  "mozmail.com",
  "comcast.net",
  "verizon.net",
  "att.net",
  "sbcglobal.net",
  "qq.com",
  "163.com",
  "yandex.ru",
  "yandex.com",
]);

export const SYSTEM_SENDER_PREFIXES: readonly string[] = [
  "mailer-daemon@",
  "postmaster@",
  "noreply@",
  "no-reply@",
  "bounce@",
  "bounces@",
];

/** Normalizes a domain name (lowercase, trimmed, trailing dots stripped). */
export function normalizeDomain(
  domain: string | null | undefined,
): string | null {
  if (typeof domain !== "string") return null;
  const cleaned = domain.trim().toLowerCase().replace(/\.+$/, "");
  if (!cleaned || /[\s@<>]/.test(cleaned) || !cleaned.includes(".")) {
    return null;
  }
  return cleaned;
}

/**
 * Safely normalizes an email address (supporting optional `Display <addr@dom>` form)
 * and strips any trailing dots on the domain part. Returns `null` when absent/invalid.
 */
export function normalizeEmailAddress(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const bracketed = /<([^<>\s]+)>\s*$/.exec(trimmed);
  const candidate = (bracketed?.[1] ?? trimmed).trim().toLowerCase();
  const at = candidate.lastIndexOf("@");
  if (at <= 0) return null;
  const local = candidate.slice(0, at);
  const domain = candidate.slice(at + 1).replace(/\.+$/, "");
  const normalized = `${local}@${domain}`;
  const parsed = EmailAddress.safeParse(normalized);
  return parsed.success ? parsed.data.toLowerCase() : null;
}

export function extractDomainFromAddress(
  address: string | null | undefined,
): string | null {
  const normalized = normalizeEmailAddress(address);
  if (!normalized) return null;
  const at = normalized.lastIndexOf("@");
  return at > 0 ? normalizeDomain(normalized.slice(at + 1)) : null;
}

export function isConsumerDomain(domain: string | null | undefined): boolean {
  const normalized = normalizeDomain(domain);
  return normalized !== null && CONSUMER_EMAIL_DOMAINS.has(normalized);
}

export function isSystemSenderAddress(
  address: string | null | undefined,
): boolean {
  const normalized = normalizeEmailAddress(address);
  if (!normalized) return false;
  return SYSTEM_SENDER_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function isOwnOutboundMailbox(
  fromAddress: string | null | undefined,
  mailboxAddresses: readonly string[],
): boolean {
  const normalizedFrom = normalizeEmailAddress(fromAddress);
  if (!normalizedFrom) return false;
  for (const mailboxAddr of mailboxAddresses) {
    if (normalizeEmailAddress(mailboxAddr) === normalizedFrom) {
      return true;
    }
  }
  return false;
}

export function resolveInboundSender(input: {
  readonly from?: string | null;
  readonly fromAddress?: string | null;
  readonly fromDomain?: string | null;
}): { fromAddress: string | null; fromDomain: string | null } {
  const fromAddress =
    normalizeEmailAddress(input.fromAddress) ??
    normalizeEmailAddress(input.from);
  const fromDomain =
    normalizeDomain(input.fromDomain) ?? extractDomainFromAddress(fromAddress);
  return { fromAddress, fromDomain };
}

export function canMatchDomainReply(options: {
  readonly fromAddress: string | null;
  readonly fromDomain: string | null;
  readonly stopOnDomainReply: boolean;
}): boolean {
  if (!options.stopOnDomainReply || options.fromDomain === null) {
    return false;
  }
  if (isConsumerDomain(options.fromDomain)) {
    return false;
  }
  if (isSystemSenderAddress(options.fromAddress)) {
    return false;
  }
  return true;
}

export interface ReplyMatchCandidate {
  readonly enrollmentId: string;
  readonly sequenceId: string;
  readonly recipientNormalized: string;
  readonly recipientDomain: string;
  readonly stopOnReply: boolean;
  readonly stopOnDomainReply: boolean;
  readonly knownInternetMessageIds: readonly string[];
  readonly knownProviderThreadIds: readonly string[];
}

export interface ReplyMatchResult {
  readonly matchKind: OutboundReplyMatchKind;
  readonly matchedEnrollmentIds: readonly string[];
  readonly fromAddress: string | null;
  readonly fromDomain: string | null;
}

/**
 * Deterministic priority matcher for inbound replies:
 * 1. `thread_header` (`inReplyTo`, `references`, or `providerThreadId`) — works even when `fromAddress === null`
 * 2. `exact_email` (`fromAddress === enrollment.recipientNormalized`) — skipped when `fromAddress === null`
 * 3. `domain` (`fromDomain === enrollment.recipientDomain` when `stopOnDomainReply`, non-consumer, non-system)
 */
export function matchReplyEnrollments(
  input: {
    readonly from?: string | null;
    readonly fromAddress: string | null;
    readonly fromDomain: string | null;
    readonly inReplyTo: string | null;
    readonly references: readonly string[];
    readonly providerThreadId: string | null;
    readonly ownMailboxAddresses?: readonly string[];
  },
  candidates: readonly ReplyMatchCandidate[],
): ReplyMatchResult {
  const { fromAddress, fromDomain } = resolveInboundSender(input);

  if (
    input.ownMailboxAddresses &&
    isOwnOutboundMailbox(fromAddress, input.ownMailboxAddresses)
  ) {
    return {
      matchKind: "none",
      matchedEnrollmentIds: [],
      fromAddress,
      fromDomain,
    };
  }

  const replyMessageIds = new Set<string>();
  if (input.inReplyTo) replyMessageIds.add(input.inReplyTo.trim());
  for (const ref of input.references) {
    if (ref.trim()) replyMessageIds.add(ref.trim());
  }
  const providerThreadId = input.providerThreadId?.trim() || null;

  // Priority 1: thread headers / providerThreadId (safe even when fromAddress === null)
  const threadMatches = candidates
    .filter((candidate) => {
      if (!candidate.stopOnReply) return false;
      const msgMatch = candidate.knownInternetMessageIds.some((id) =>
        replyMessageIds.has(id.trim()),
      );
      const threadMatch =
        providerThreadId !== null &&
        candidate.knownProviderThreadIds.some(
          (tid) => tid.trim() === providerThreadId,
        );
      return msgMatch || threadMatch;
    })
    .map((c) => c.enrollmentId);

  if (threadMatches.length > 0) {
    return {
      matchKind: "thread_header",
      matchedEnrollmentIds: [...new Set(threadMatches)],
      fromAddress,
      fromDomain,
    };
  }

  // Priority 2: exact normalized email address (only when fromAddress !== null)
  if (fromAddress !== null) {
    const exactMatches = candidates
      .filter(
        (candidate) =>
          candidate.stopOnReply &&
          normalizeEmailAddress(candidate.recipientNormalized) === fromAddress,
      )
      .map((c) => c.enrollmentId);
    if (exactMatches.length > 0) {
      return {
        matchKind: "exact_email",
        matchedEnrollmentIds: [...new Set(exactMatches)],
        fromAddress,
        fromDomain,
      };
    }
  }

  // Priority 3: non-consumer, non-system domain match when stopOnDomainReply is enabled
  if (fromDomain !== null) {
    const domainMatches = candidates
      .filter(
        (candidate) =>
          candidate.stopOnReply &&
          canMatchDomainReply({
            fromAddress,
            fromDomain,
            stopOnDomainReply: candidate.stopOnDomainReply,
          }) &&
          normalizeDomain(candidate.recipientDomain) === fromDomain,
      )
      .map((c) => c.enrollmentId);
    if (domainMatches.length > 0) {
      return {
        matchKind: "domain",
        matchedEnrollmentIds: [...new Set(domainMatches)],
        fromAddress,
        fromDomain,
      };
    }
  }

  return {
    matchKind: "none",
    matchedEnrollmentIds: [],
    fromAddress,
    fromDomain,
  };
}

/** Deterministic heuristic classifier for bounded untrusted reply snippets. */
export function classifyReplySnippet(
  subject: string,
  snippet?: string | null,
): OutboundReplyClassification {
  const combined = `${subject}\n${snippet ?? ""}`.toLowerCase();

  if (
    /\b(unsubscribe|remove me|stop emailing|opt out|take me off|do not contact)\b/.test(
      combined,
    )
  ) {
    return "unsubscribe_request";
  }
  if (
    /\b(out of office|auto-?reply|automatic reply|ooo|on vacation|away from (my )?desk|paternity|maternity leave)\b/.test(
      combined,
    )
  ) {
    return "out_of_office";
  }
  if (
    /\b(not interested|no thanks|no thank you|pass for now|not a fit|not looking)\b/.test(
      combined,
    )
  ) {
    return "not_interested";
  }
  if (
    /\b(reach out to|talk to|looping in|forward(ed)? (this )?to|right person is|cc'd|ccing)\b/.test(
      combined,
    )
  ) {
    return "referral";
  }
  if (
    /\b(book a call|schedule|calendar|calendly|meet (next|this)|available (monday|tuesday|wednesday|thursday|friday)|let's chat|set up a time)\b/.test(
      combined,
    )
  ) {
    return "meeting_request";
  }
  if (
    /\b(too expensive|no budget|already have|using a competitor|not the right time|check back)\b/.test(
      combined,
    )
  ) {
    return "objection";
  }
  if (
    /\b(interested|tell me more|sounds good|send more info|happy to learn|curious)\b/.test(
      combined,
    )
  ) {
    return "interested";
  }
  return "unknown";
}
