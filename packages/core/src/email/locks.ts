import { sql } from "drizzle-orm";
import type { DbExecutor } from "../db/index.ts";

export function normalizeEmailOrDomain(emailOrDomain: string): {
  address: string;
  domain: string;
} {
  const normalized = emailOrDomain.trim().toLowerCase();
  const atIndex = normalized.lastIndexOf("@");
  const domain = atIndex >= 0 ? normalized.slice(atIndex + 1) : normalized;
  return { address: normalized, domain };
}

export function normalizeSenderKey(senderKey: string): string {
  return senderKey.trim().toLowerCase();
}

export function extractNormalizedEmailAddress(raw: string): {
  address: string;
  domain: string;
} {
  const trimmed = raw.trim();
  const angleMatch = /<([^<>]+)>/.exec(trimmed);
  const candidate = angleMatch ? (angleMatch[1] ?? trimmed) : trimmed;
  return normalizeEmailOrDomain(candidate);
}

export async function acquireEmailSenderLock(
  tx: DbExecutor,
  organizationId: string,
  senderKey: string,
): Promise<void> {
  const normalized = normalizeSenderKey(senderKey);
  if (!normalized) return;
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["email_sender", organizationId, normalized])}, 0))`,
  );
}

/**
 * Serializes sender registrations sharing an organizational domain within an
 * organization so concurrent `outbound_1to1` and `transactional` registrations
 * cannot both observe an empty conflict check and commit.
 */
export async function acquireEmailOrgDomainRegistrationLock(
  tx: DbExecutor,
  organizationId: string,
  organizationalDomain: string,
): Promise<void> {
  const normalized = organizationalDomain.trim().toLowerCase().replace(/\.+$/, "");
  if (!normalized) return;
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["email_sender_org_domain", organizationId, normalized])}, 0))`,
  );
}

/**
 * Acquires transaction-scoped PostgreSQL advisory locks in strict canonical
 * order (domain -> address -> optional senderKey) to prevent AB-BA deadlocks
 * across concurrent dispatchers and suppression writers.
 */
export async function acquireEmailRecipientLock(
  tx: DbExecutor,
  organizationId: string,
  emailOrDomain: string,
  options?: { senderKey?: string | undefined },
): Promise<void> {
  const { address, domain } = normalizeEmailOrDomain(emailOrDomain);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["email_domain", organizationId, domain])}, 0))`,
  );
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["email_addr", organizationId, address])}, 0))`,
  );
  if (options?.senderKey) {
    await acquireEmailSenderLock(tx, organizationId, options.senderKey);
  }
}

/**
 * Acquires transaction-scoped advisory locks for a bulk batch in fixed global
 * canonical order: sorted unique domains, then sorted unique addresses, then
 * optional senderKey.
 */
export async function acquireEmailBatchLocks(
  tx: DbExecutor,
  organizationId: string,
  addresses: readonly string[],
  senderKey?: string | undefined,
): Promise<void> {
  const domains = new Set<string>();
  const normalizedAddresses = new Set<string>();
  for (const raw of addresses) {
    const { address, domain } = normalizeEmailOrDomain(raw);
    if (domain) domains.add(domain);
    if (address) normalizedAddresses.add(address);
  }
  for (const domain of [...domains].sort()) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["email_domain", organizationId, domain])}, 0))`,
    );
  }
  for (const address of [...normalizedAddresses].sort()) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["email_addr", organizationId, address])}, 0))`,
    );
  }
  if (senderKey) {
    await acquireEmailSenderLock(tx, organizationId, senderKey);
  }
}
