import { and, eq, inArray } from "drizzle-orm";
import type { z } from "zod";
import {
  CompanyRecord,
  ContactRecord,
  DealRecord,
  DealStageFamily,
} from "@owneverything/contracts";
import { companies, contacts, type DbExecutor } from "@owneverything/core";
import {
  companyProfiles,
  contactProfiles,
  dealContacts,
  deals,
} from "./schema.ts";
import { iso } from "./shared.ts";

/* Hydration of shared core records with CRM-owned profile fields (ADR 0047). */

export const SYSTEM_OBJECT_IDS = {
  company: "00000000-0000-4000-8000-000000000001",
  contact: "00000000-0000-4000-8000-000000000002",
  deal: "00000000-0000-4000-8000-000000000003",
} as const;

export const companyColumns = {
  id: companies.id,
  name: companies.name,
  attributes: companies.attributes,
  version: companies.version,
  domain: companyProfiles.domain,
  industry: companyProfiles.industry,
  sizeBand: companyProfiles.sizeBand,
  address: companyProfiles.address,
  phone: companyProfiles.phone,
  placeId: companyProfiles.placeId,
  description: companyProfiles.description,
  faviconUrl: companyProfiles.faviconUrl,
  enrichedAt: companyProfiles.enrichedAt,
  customAttributes: companyProfiles.attributes,
};
export const companyProfileJoin = and(
  eq(companyProfiles.organizationId, companies.organizationId),
  eq(companyProfiles.companyId, companies.id),
);
export function toCompany(row: Record<string, unknown>) {
  return CompanyRecord.parse({
    ...row,
    domain: row["domain"] ?? null,
    industry: row["industry"] ?? null,
    sizeBand: row["sizeBand"] ?? null,
    address: row["address"] ?? null,
    phone: row["phone"] ?? null,
    placeId: row["placeId"] ?? null,
    description: row["description"] ?? null,
    faviconUrl: row["faviconUrl"] ?? null,
    enrichedAt: row["enrichedAt"]
      ? iso(row["enrichedAt"] as Date | string)
      : null,
    customAttributes: (row["customAttributes"] as Record<string, unknown> | null) ?? {},
  });
}
export async function loadCompany(
  tx: DbExecutor,
  organizationId: string,
  id: string,
) {
  const [row] = await tx
    .select(companyColumns)
    .from(companies)
    .leftJoin(companyProfiles, companyProfileJoin)
    .where(and(eq(companies.organizationId, organizationId), eq(companies.id, id)));
  return row ? toCompany(row) : null;
}

export const contactColumns = {
  id: contacts.id,
  displayName: contacts.displayName,
  email: contacts.email,
  companyId: contacts.companyId,
  attributes: contacts.attributes,
  version: contacts.version,
  title: contactProfiles.title,
  additionalEmails: contactProfiles.additionalEmails,
  phones: contactProfiles.phones,
  mergedIntoId: contactProfiles.mergedIntoId,
  enrichedAt: contactProfiles.enrichedAt,
  customAttributes: contactProfiles.attributes,
};
export const contactProfileJoin = and(
  eq(contactProfiles.organizationId, contacts.organizationId),
  eq(contactProfiles.contactId, contacts.id),
);
export function toContact(row: Record<string, unknown>) {
  return ContactRecord.parse({
    ...row,
    title: row["title"] ?? null,
    additionalEmails: row["additionalEmails"] ?? [],
    phones: row["phones"] ?? [],
    mergedIntoId: row["mergedIntoId"] ?? null,
    enrichedAt: row["enrichedAt"]
      ? iso(row["enrichedAt"] as Date | string)
      : null,
    customAttributes: (row["customAttributes"] as Record<string, unknown> | null) ?? {},
  });
}
export async function loadContact(
  tx: DbExecutor,
  organizationId: string,
  id: string,
) {
  const [row] = await tx
    .select(contactColumns)
    .from(contacts)
    .leftJoin(contactProfiles, contactProfileJoin)
    .where(and(eq(contacts.organizationId, organizationId), eq(contacts.id, id)));
  return row ? toContact(row) : null;
}

export const legacyStages = DealStageFamily.options;
/** The compatibility family of a configured stage key (ADR 0047). */
export function familyOf(key: string): z.infer<typeof DealStageFamily> {
  return (legacyStages as readonly string[]).includes(key)
    ? (key as z.infer<typeof DealStageFamily>)
    : "discovery";
}
export const categoryOf = (family: string) =>
  family === "won" ? "won" : family === "lost" ? "lost" : "open";

export type DealRow = typeof deals.$inferSelect;
export async function contactRoles(
  tx: DbExecutor,
  organizationId: string,
  dealIds: readonly string[],
) {
  const roles = new Map<string, { contactId: string; role: string }[]>();
  if (!dealIds.length) return roles;
  const rows = await tx
    .select()
    .from(dealContacts)
    .where(
      and(
        eq(dealContacts.organizationId, organizationId),
        inArray(dealContacts.dealId, [...dealIds]),
      ),
    )
    .orderBy(dealContacts.dealId, dealContacts.position);
  for (const row of rows)
    roles.set(row.dealId, [
      ...(roles.get(row.dealId) ?? []),
      { contactId: row.contactId, role: row.role },
    ]);
  return roles;
}
export function toDeal(
  row: Omit<DealRow, "organizationId"> & Record<string, unknown>,
  roles: Map<string, { contactId: string; role: string }[]>,
) {
  return DealRecord.parse({
    ...row,
    stageCategory: categoryOf(row.stage),
    contactRoles: roles.get(row.id) ?? [],
    customAttributes: row.customAttributes ?? {},
  });
}
export async function loadDeal(
  tx: DbExecutor,
  organizationId: string,
  id: string,
  lock = false,
) {
  const query = tx
    .select()
    .from(deals)
    .where(and(eq(deals.organizationId, organizationId), eq(deals.id, id)));
  const [row] = lock ? await query.for("update") : await query;
  if (!row) return null;
  return toDeal(row, await contactRoles(tx, organizationId, [row.id]));
}
export async function hydrateDeals<T extends Omit<DealRow, "organizationId">>(
  tx: DbExecutor,
  organizationId: string,
  rows: T[],
) {
  const roles = await contactRoles(
    tx,
    organizationId,
    rows.map((row) => row.id),
  );
  return rows.map((row) => ({
    ...row,
    stageCategory: categoryOf(row.stage),
    contactRoles: roles.get(row.id) ?? [],
    customAttributes: row.customAttributes ?? {},
  }));
}
export const dealColumns = {
  id: deals.id,
  name: deals.name,
  companyId: deals.companyId,
  contactId: deals.contactId,
  valueMinor: deals.valueMinor,
  currency: deals.currency,
  stage: deals.stage,
  stageKey: deals.stageKey,
  ownerId: deals.ownerId,
  expectedCloseDate: deals.expectedCloseDate,
  probability: deals.probability,
  source: deals.source,
  lostReason: deals.lostReason,
  attributes: deals.attributes,
  customAttributes: deals.customAttributes,
  version: deals.version,
};
/** Normalize a typed domain or URL to a hostname key without `www.`. */
export function domainKey(domain: string) {
  return domain
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .replace(/^www\./, "")
    .replace(/\.$/, "");
}
export const emailKey = (address: string) => address.trim().toLowerCase();
