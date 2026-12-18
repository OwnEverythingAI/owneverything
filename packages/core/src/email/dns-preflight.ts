import { AsyncLocalStorage } from "node:async_hooks";
import dns from "node:dns/promises";
import {
  DnsPreflightResult,
  type DnsRecordCheck,
  type EmailProviderKind,
} from "@owneverything/contracts";
import { extractOrganizationalDomain } from "./domain-policy.ts";

export interface DnsResolver {
  resolveTxt(hostname: string): Promise<string[][]>;
  resolveMx(
    hostname: string,
  ): Promise<Array<{ exchange: string; priority: number }>>;
}

export const DEFAULT_DKIM_SELECTORS: readonly string[] = [
  "default",
  "google",
  "agentmail",
  "resend",
  "k1",
];

const defaultDnsResolver: DnsResolver = {
  resolveTxt: (hostname) => dns.resolveTxt(hostname),
  resolveMx: (hostname) => dns.resolveMx(hostname),
};

const dnsResolverOverride = new AsyncLocalStorage<DnsResolver>();

/**
 * Runs `fn` with a scoped `DnsResolver` (useful for unit and integration tests
 * without touching live DNS or mutating global state).
 */
export function withDnsResolver<T>(resolver: DnsResolver, fn: () => T): T {
  return dnsResolverOverride.run(resolver, fn);
}

export function resolveDnsResolver(explicit?: DnsResolver): DnsResolver {
  return explicit ?? dnsResolverOverride.getStore() ?? defaultDnsResolver;
}

function errorCodeOf(error: unknown): string | null {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.trim()) return code.trim();
  }
  return null;
}

function isMissingDnsRecordError(error: unknown): boolean {
  const code = errorCodeOf(error);
  return code === "ENODATA" || code === "ENOTFOUND";
}

function errorDetail(error: unknown): string {
  const code = errorCodeOf(error);
  if (code) return code;
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim().slice(0, 200);
  }
  return "DNS lookup failed";
}

function normalizeTxt(chunks: string[][]): string[] {
  return chunks.map((entry) => entry.join(""));
}

const CUSTOM_MAIL_FROM_SUBDOMAIN: Partial<Record<EmailProviderKind, string>> = {
  agentmail: "mail",
  ses: "mail",
  resend: "send",
};

export async function verifySenderDnsPreflight(
  rawDomain: string,
  options: {
    dkimSelectors?: readonly string[];
    providerKind?: EmailProviderKind;
    resolver?: DnsResolver;
    now?: () => Date;
  } = {},
): Promise<DnsPreflightResult> {
  const domain = rawDomain.trim().toLowerCase().replace(/\.+$/, "");
  const resolver = resolveDnsResolver(options.resolver);
  const checkedAt = (options.now?.() ?? new Date()).toISOString();
  const selectors = options.dkimSelectors?.length
    ? options.dkimSelectors
    : options.providerKind === "agentmail"
      ? ["agentmail"]
      : options.providerKind === "resend"
        ? ["resend"]
        : DEFAULT_DKIM_SELECTORS;
  const errors: string[] = [];

  // 1. SPF (and custom MAIL FROM validation at mail.<domain> for AgentMail/SES
  //    or send.<domain> for Resend)
  const isSpfRecord = (record: string): boolean =>
    /^v=spf1\b/i.test(record.trim());
  const isPermissiveSpf = (record: string): boolean =>
    /(?:^|\s)\+?all(?:\s|$)/i.test(record);
  const mailFromPrefix =
    options.providerKind !== undefined
      ? CUSTOM_MAIL_FROM_SUBDOMAIN[options.providerKind]
      : undefined;
  const supportsCustomMailFrom = mailFromPrefix !== undefined;
  const mailFromHost =
    mailFromPrefix && !domain.startsWith(`${mailFromPrefix}.`)
      ? `${mailFromPrefix}.${domain}`
      : null;

  type MailFromCheckResult =
    | { status: "missing" }
    | { status: "transient_error"; detail: string }
    | { status: "permissive"; records: string[]; detail: string }
    | { status: "missing_mx"; records: string[]; detail: string }
    | {
        status: "ok";
        records: string[];
        mxRecords: string[];
        detail: string;
      };

  async function inspectCustomMailFrom(): Promise<MailFromCheckResult> {
    if (!mailFromHost) return { status: "missing" };
    let mailSpf: string[];
    try {
      const mailRecords = normalizeTxt(await resolver.resolveTxt(mailFromHost));
      mailSpf = mailRecords.filter(isSpfRecord);
      if (mailSpf.length === 0) return { status: "missing" };
    } catch (error) {
      if (isMissingDnsRecordError(error)) {
        return { status: "missing" };
      }
      return { status: "transient_error", detail: errorDetail(error) };
    }

    if (mailSpf.some(isPermissiveSpf)) {
      return {
        status: "permissive",
        records: mailSpf,
        detail: `Permissive +all or bare all SPF mechanism is forbidden (${mailFromHost})`,
      };
    }

    let validMailMx: string[];
    try {
      const mailMx = await resolver.resolveMx(mailFromHost);
      validMailMx = mailMx
        .map((m) => m.exchange.trim())
        .filter((exchange) => exchange.length > 0 && exchange !== ".");
      if (validMailMx.length === 0) {
        return {
          status: "missing_mx",
          records: mailSpf,
          detail: `Custom MAIL FROM MX record missing at ${mailFromHost}`,
        };
      }
    } catch (error) {
      return {
        status: "missing_mx",
        records: mailSpf,
        detail: `Custom MAIL FROM MX lookup failed at ${mailFromHost} (${errorDetail(error)})`,
      };
    }

    return {
      status: "ok",
      records: mailSpf,
      mxRecords: validMailMx,
      detail: `Matched custom MAIL FROM SPF and MX at ${mailFromHost}`,
    };
  }

  let spf: DnsRecordCheck;
  let verifiedMailFromMx: string[] | null = null;
  let apexTxtRecords: string[] = [];
  let apexSpfRecords: string[] = [];
  let apexTransientError: string | null = null;
  try {
    apexTxtRecords = normalizeTxt(await resolver.resolveTxt(domain));
    apexSpfRecords = apexTxtRecords.filter(isSpfRecord);
  } catch (error) {
    if (!isMissingDnsRecordError(error)) {
      apexTransientError = errorDetail(error);
    }
  }

  if (apexTransientError) {
    // Never mask transient apex DNS lookup failures (e.g. ETIMEDOUT / ESERVFAIL)
    // with a custom MAIL FROM fallback, regardless of provider.
    spf = { ok: false, records: [], detail: apexTransientError };
    errors.push(`SPF lookup failed (${apexTransientError})`);
  } else if (apexSpfRecords.some(isPermissiveSpf)) {
    spf = {
      ok: false,
      records: apexSpfRecords,
      detail: "Permissive +all or bare all SPF mechanism is forbidden",
    };
    errors.push("SPF record allows +all/all");
  } else if (supportsCustomMailFrom) {
    // Always inspect the provider's custom MAIL FROM host if present so a
    // permissive or MX-less custom MAIL FROM cannot hide behind a strict apex SPF.
    const mailFrom = await inspectCustomMailFrom();
    if (mailFrom.status === "permissive") {
      spf = { ok: false, records: mailFrom.records, detail: mailFrom.detail };
      errors.push("SPF record allows +all/all");
    } else if (mailFrom.status === "missing_mx") {
      spf = { ok: false, records: mailFrom.records, detail: mailFrom.detail };
      errors.push("Custom MAIL FROM MX record missing");
    } else if (mailFrom.status === "ok") {
      spf = { ok: true, records: mailFrom.records, detail: mailFrom.detail };
      verifiedMailFromMx = mailFrom.mxRecords;
    } else if (mailFrom.status === "transient_error") {
      spf = { ok: false, records: [], detail: mailFrom.detail };
      errors.push(`SPF lookup failed (${mailFrom.detail})`);
    } else if (apexSpfRecords.length > 0) {
      spf = { ok: true, records: apexSpfRecords, detail: null };
    } else {
      spf = {
        ok: false,
        records: apexTxtRecords,
        detail: "Missing v=spf1 TXT record",
      };
      errors.push("SPF record missing");
    }
  } else if (apexSpfRecords.length > 0) {
    spf = { ok: true, records: apexSpfRecords, detail: null };
  } else {
    spf = {
      ok: false,
      records: apexTxtRecords,
      detail: "Missing v=spf1 TXT record",
    };
    errors.push("SPF record missing");
  }

  // 2. DKIM
  let dkim: DnsRecordCheck = {
    ok: false,
    records: [],
    detail: `No DKIM TXT record found for selectors: ${selectors.join(", ")}`,
  };
  const dkimRecordsFound: string[] = [];
  for (const selector of selectors) {
    const host = `${selector.trim().toLowerCase()}._domainkey.${domain}`;
    try {
      const records = normalizeTxt(await resolver.resolveTxt(host));
      const matching = records.filter((r) => {
        const keyMatch = /(?:^|[;\s])p=([^;\s]*)/i.exec(r);
        if (!keyMatch) return false;
        const keyVal = (keyMatch[1] ?? "").trim();
        return keyVal.length > 0 && /^[A-Za-z0-9+/=]+$/.test(keyVal);
      });
      if (matching.length > 0) {
        dkimRecordsFound.push(...matching);
        dkim = {
          ok: true,
          records: dkimRecordsFound,
          detail: `Matched selector ${selector}`,
        };
        break;
      }
    } catch {
      // Try next selector.
    }
  }
  if (!dkim.ok) {
    errors.push("DKIM record missing");
  }

  // 3. DMARC (with organizational-domain fallback)
  let dmarc: DnsRecordCheck;
  const dmarcPolicyMatch = (record: string): boolean =>
    /^v=DMARC1\b/i.test(record.trim()) &&
    /(?:^|[;\s])p=(none|quarantine|reject)\b/i.test(record);
  const orgDomain = extractOrganizationalDomain(domain);
  const orgDomainCandidate = orgDomain && orgDomain !== domain ? orgDomain : null;
  try {
    let records = normalizeTxt(await resolver.resolveTxt(`_dmarc.${domain}`));
    let dmarcRecords = records.filter(dmarcPolicyMatch);
    if (dmarcRecords.length === 0 && orgDomainCandidate) {
      try {
        const orgRecords = normalizeTxt(
          await resolver.resolveTxt(`_dmarc.${orgDomainCandidate}`),
        );
        const orgDmarc = orgRecords.filter(dmarcPolicyMatch);
        if (orgDmarc.length > 0) {
          records = orgRecords;
          dmarcRecords = orgDmarc;
        }
      } catch {
        // Keep original lookup result if org-domain lookup also misses.
      }
    }
    if (dmarcRecords.length === 0) {
      dmarc = {
        ok: false,
        records,
        detail: "Missing v=DMARC1 TXT record with valid p= policy",
      };
      errors.push("DMARC record missing");
    } else {
      dmarc = { ok: true, records: dmarcRecords, detail: null };
    }
  } catch (error) {
    let resolvedViaOrg: DnsRecordCheck | null = null;
    if (orgDomainCandidate && isMissingDnsRecordError(error)) {
      try {
        const orgRecords = normalizeTxt(
          await resolver.resolveTxt(`_dmarc.${orgDomainCandidate}`),
        );
        const orgDmarc = orgRecords.filter(dmarcPolicyMatch);
        if (orgDmarc.length > 0) {
          resolvedViaOrg = { ok: true, records: orgDmarc, detail: null };
        }
      } catch {
        // Ignore fallback failure and report original error.
      }
    }
    if (resolvedViaOrg) {
      dmarc = resolvedViaOrg;
    } else {
      const detail = errorDetail(error);
      dmarc = { ok: false, records: [], detail };
      errors.push(`DMARC lookup failed (${detail})`);
    }
  }

  // 4. MX
  // Resend sending-only subdomains publish bounce/return-path MX at send.<domain>
  // rather than the subdomain apex unless receiving is explicitly enabled.
  const fallbackMailFromMx =
    options.providerKind === "resend" &&
    mailFromHost !== null &&
    verifiedMailFromMx !== null &&
    verifiedMailFromMx.length > 0
      ? verifiedMailFromMx
      : null;
  let mx: DnsRecordCheck;
  try {
    const mxEntries = await resolver.resolveMx(domain);
    const valid = mxEntries
      .map((m) => m.exchange.trim())
      .filter((exchange) => exchange.length > 0 && exchange !== ".");
    if (valid.length === 0) {
      if (fallbackMailFromMx) {
        mx = {
          ok: true,
          records: fallbackMailFromMx,
          detail: `Matched custom MAIL FROM MX at ${mailFromHost}`,
        };
      } else {
        mx = { ok: false, records: [], detail: "No valid MX records found" };
        errors.push("MX record missing");
      }
    } else {
      mx = { ok: true, records: valid, detail: null };
    }
  } catch (error) {
    if (fallbackMailFromMx && isMissingDnsRecordError(error)) {
      mx = {
        ok: true,
        records: fallbackMailFromMx,
        detail: `Matched custom MAIL FROM MX at ${mailFromHost}`,
      };
    } else {
      const detail = errorDetail(error);
      mx = { ok: false, records: [], detail };
      errors.push(`MX lookup failed (${detail})`);
    }
  }

  return DnsPreflightResult.parse({
    ok: spf.ok && dkim.ok && dmarc.ok && mx.ok,
    domain,
    checkedAt,
    spf,
    dkim,
    dmarc,
    mx,
    errors,
  });
}

export const DEFAULT_MX_CACHE_TTL_MS = 5 * 60_000;
export const DEFAULT_MX_CACHE_MAX = 1000;

export interface MxCacheEntry {
  ok: boolean;
  detail: string | null;
  expiresAt: number;
}

const defaultMxCache = new Map<string, MxCacheEntry>();

export function clearRecipientMxCache(): void {
  defaultMxCache.clear();
}

export async function verifyRecipientMx(
  rawDomain: string,
  options: {
    resolver?: DnsResolver;
    cache?: Map<string, MxCacheEntry>;
    ttlMs?: number;
    maxEntries?: number;
    nowMs?: number;
  } = {},
): Promise<{ ok: boolean; detail: string | null }> {
  const domain = rawDomain.trim().toLowerCase().replace(/\.+$/, "");
  if (!domain) return { ok: false, detail: "Empty recipient domain" };
  const useDefaultCache = !options.resolver && !dnsResolverOverride.getStore();
  const cache = options.cache ?? (useDefaultCache ? defaultMxCache : undefined);
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_MX_CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_MX_CACHE_MAX;

  if (cache) {
    const hit = cache.get(domain);
    if (hit && hit.expiresAt > nowMs) {
      return { ok: hit.ok, detail: hit.detail };
    }
    if (hit) cache.delete(domain);
  }

  const resolver = resolveDnsResolver(options.resolver);
  let result: { ok: boolean; detail: string | null };
  let cacheable = false;
  try {
    const mxEntries = await resolver.resolveMx(domain);
    const valid = mxEntries.filter(
      (entry) => entry.exchange.trim().length > 0 && entry.exchange.trim() !== ".",
    );
    result =
      valid.length > 0
        ? { ok: true, detail: null }
        : { ok: false, detail: "No MX records found" };
    cacheable = true;
  } catch (error) {
    const code =
      error && typeof error === "object"
        ? (error as { code?: unknown }).code
        : undefined;
    cacheable = code === "ENOTFOUND" || code === "ENODATA";
    result = { ok: false, detail: errorDetail(error) };
  }

  if (cache && cacheable && maxEntries > 0) {
    if (cache.size >= maxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(domain, { ...result, expiresAt: nowMs + ttlMs });
  }

  return result;
}
