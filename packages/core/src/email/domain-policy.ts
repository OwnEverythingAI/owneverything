import { parse as parseDomain } from "tldts";

export function normalizeDomainName(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, "");
}

/**
 * Extracts the registrable/organizational domain using the Public Suffix List
 * (ICANN rules; non-ICANN test TLDs like `.test` also parse cleanly to 2 labels).
 * Returns `null` for empty inputs, IP literals, single-label hosts (`localhost`),
 * or bare public suffixes (`co.uk`, `com.my`).
 */
export function extractOrganizationalDomain(rawDomain: string): string | null {
  const domain = normalizeDomainName(rawDomain);
  if (!domain || domain.includes(":")) return null;
  const parsed = parseDomain(domain, {
    allowIcannDomains: true,
    allowPrivateDomains: false,
    detectIp: true,
  });
  if (parsed.isIp || !parsed.domain) return null;
  return parsed.domain;
}

export function domainsShareOrganizationalDomain(a: string, b: string): boolean {
  const normA = normalizeDomainName(a);
  const normB = normalizeDomainName(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  const orgA = extractOrganizationalDomain(normA);
  const orgB = extractOrganizationalDomain(normB);
  return Boolean(orgA && orgB && orgA === orgB);
}

export function parseConfiguredRootDomains(
  rawConfigured?: string | null,
): string[] {
  if (!rawConfigured) return [];
  return rawConfigured
    .split(",")
    .map((entry) => normalizeDomainName(entry))
    .filter(Boolean);
}

/**
 * Returns `true` when `rawDomain` is an apex/root domain (per PSL), a bare
 * public suffix, an invalid/IP/single-label host, or listed in `configuredRoots`.
 */
export function isApexDomainWithRoots(
  rawDomain: string,
  configuredRoots: readonly string[] = [],
): boolean {
  const domain = normalizeDomainName(rawDomain);
  if (!domain || domain.includes(":")) return true;
  if (configuredRoots.includes(domain)) return true;

  const parsed = parseDomain(domain, {
    allowIcannDomains: true,
    allowPrivateDomains: false,
    detectIp: true,
  });
  if (parsed.isIp || !parsed.domain) return true;
  return !parsed.subdomain;
}
