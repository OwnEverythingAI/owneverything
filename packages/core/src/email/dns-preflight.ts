import { AsyncLocalStorage } from "node:async_hooks";
import dns from "node:dns/promises";
import { DnsPreflightResult, type DnsRecordCheck } from "@owneverything/contracts";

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

function errorDetail(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.trim()) return code.trim();
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim().slice(0, 200);
  }
  return "DNS lookup failed";
}

function normalizeTxt(chunks: string[][]): string[] {
  return chunks.map((entry) => entry.join(""));
}

export async function verifySenderDnsPreflight(
  rawDomain: string,
  options: {
    dkimSelectors?: readonly string[];
    resolver?: DnsResolver;
    now?: () => Date;
  } = {},
): Promise<DnsPreflightResult> {
  const domain = rawDomain.trim().toLowerCase().replace(/\.+$/, "");
  const resolver = resolveDnsResolver(options.resolver);
  const checkedAt = (options.now?.() ?? new Date()).toISOString();
  const selectors = options.dkimSelectors?.length
    ? options.dkimSelectors
    : DEFAULT_DKIM_SELECTORS;
  const errors: string[] = [];

  // 1. SPF
  let spf: DnsRecordCheck;
  try {
    const records = normalizeTxt(await resolver.resolveTxt(domain));
    const spfRecords = records.filter((r) => /^v=spf1\b/i.test(r.trim()));
    if (spfRecords.length === 0) {
      spf = { ok: false, records, detail: "Missing v=spf1 TXT record" };
      errors.push("SPF record missing");
    } else if (spfRecords.some((r) => /(?:^|\s)\+?all(?:\s|$)/i.test(r))) {
      spf = {
        ok: false,
        records: spfRecords,
        detail: "Permissive +all or bare all SPF mechanism is forbidden",
      };
      errors.push("SPF record allows +all/all");
    } else {
      spf = { ok: true, records: spfRecords, detail: null };
    }
  } catch (error) {
    const detail = errorDetail(error);
    spf = { ok: false, records: [], detail };
    errors.push(`SPF lookup failed (${detail})`);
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
  const orgDomainCandidate = (() => {
    const labels = domain.split(".").filter(Boolean);
    if (labels.length <= 2) return null;
    const lastTwo = labels.slice(-2).join(".");
    // Common two-label public suffixes (e.g. co.uk, com.au) -> need 3 labels for org domain
    const commonSecondLevel = new Set([
      "co.uk",
      "org.uk",
      "ac.uk",
      "gov.uk",
      "com.au",
      "net.au",
      "org.au",
      "co.jp",
      "co.nz",
      "com.br",
      "co.in",
    ]);
    if (commonSecondLevel.has(lastTwo)) {
      return labels.length > 3 ? labels.slice(-3).join(".") : null;
    }
    return lastTwo;
  })();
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
    if (orgDomainCandidate) {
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
  let mx: DnsRecordCheck;
  try {
    const mxEntries = await resolver.resolveMx(domain);
    const valid = mxEntries
      .map((m) => m.exchange.trim())
      .filter((exchange) => exchange.length > 0 && exchange !== ".");
    if (valid.length === 0) {
      mx = { ok: false, records: [], detail: "No valid MX records found" };
      errors.push("MX record missing");
    } else {
      mx = { ok: true, records: valid, detail: null };
    }
  } catch (error) {
    const detail = errorDetail(error);
    mx = { ok: false, records: [], detail };
    errors.push(`MX lookup failed (${detail})`);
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
