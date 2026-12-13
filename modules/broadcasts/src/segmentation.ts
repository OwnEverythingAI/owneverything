import { randomUUID } from "node:crypto";
import type { z } from "zod";
import {
  CompanyRecord,
  ContactRecord,
  ContactSearchPage,
  CrmListEntryPage,
  SegmentedRecipientCandidate,
  type BroadcastGeoFilter,
  type BroadcastTagFilter,
  type CrmFilterGroup,
} from "@owneverything/contracts";
import { isValidSuppressionEmail, type ActionRuntime } from "@owneverything/core";
import { BROADCASTS_TARGETING_SERVICE } from "./index.ts";

type CrmCompanyRecord = z.infer<typeof CompanyRecord>;
type CrmContactRecord = z.infer<typeof ContactRecord>;
type CrmFilterGroupValue = z.infer<typeof CrmFilterGroup>;

export const BROADCASTS_TARGETING_ALLOWED_ACTIONS = [
  "crm.list.get",
  "crm.listEntry.list",
  "crm.contact.search",
  "crm.contact.get",
  "crm.company.get",
] as const;

export type SegmentationExecuteFn = ActionRuntime["execute"];

export interface AudienceSegmentationCriteria {
  readonly id: string;
  readonly topicKey: string;
  readonly crmListId: string | null;
  readonly crmFilter: CrmFilterGroupValue | null;
  readonly geoFilter: BroadcastGeoFilter | null;
  readonly tagFilter: BroadcastTagFilter | null;
  readonly captureFormSlugs: readonly string[];
  readonly requireDoubleOptIn: boolean;
}

export interface SegmentationSnapshotInput {
  readonly execute: SegmentationExecuteFn;
  readonly organizationId: string;
  readonly audience: AudienceSegmentationCriteria;
  readonly maxContacts?: number | undefined;
}

export interface SegmentationSnapshotResult {
  readonly audienceId: string;
  readonly totalMatchedCrm: number;
  readonly candidates: readonly SegmentedRecipientCandidate[];
  readonly evaluatedAt: string;
}

export type ContactSnapshotItem = {
  readonly contact: CrmContactRecord;
  readonly companyName: string | null;
  readonly listEntryAttributes: Readonly<Record<string, unknown>> | null;
};

function normalizeStringTokens(value: unknown): string[] {
  if (typeof value === "string") {
    return value
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed) out.push(trimmed);
      }
    }
    return out;
  }
  return [];
}

function readAttrTokens(
  source: Readonly<Record<string, unknown>> | null | undefined,
  keys: readonly string[],
): string[] {
  if (!source) return [];
  const out: string[] = [];
  for (const key of keys) {
    if (!Object.hasOwn(source, key)) continue;
    out.push(...normalizeStringTokens(source[key]));
  }
  return out;
}

function normalizedSet(values: readonly string[] | undefined): Set<string> {
  return new Set(
    (values ?? []).map((v) => v.trim().toLowerCase()).filter(Boolean),
  );
}

export interface GeoMatchResult {
  readonly matched: boolean;
  readonly matchedTowns: string[];
}

export function matchesGeoFilter(
  geoFilter: BroadcastGeoFilter | null | undefined,
  input: {
    readonly contact: CrmContactRecord;
    readonly company?: CrmCompanyRecord | null | undefined;
    readonly listEntryAttributes?: Readonly<Record<string, unknown>> | null;
  },
): GeoMatchResult {
  const custom = input.contact.customAttributes as
    | Readonly<Record<string, unknown>>
    | undefined;
  const attrs = input.contact.attributes as
    | Readonly<Record<string, unknown>>
    | undefined;
  const entryAttrs = input.listEntryAttributes;
  const companyCustom = input.company?.customAttributes as
    | Readonly<Record<string, unknown>>
    | undefined;
  const companyAddr = input.company?.address ?? null;

  const townKey = geoFilter?.townAttributeKey ?? "town";
  const cityKeys = [townKey, "town", "city", `crm.${townKey}`, "crm.town", "crm.city"];
  const regionKeys = ["region", "state", "crm.region", "crm.state"];
  const countryKeys = ["country", "crm.country"];

  const contactCities = [
    ...readAttrTokens(custom, cityKeys),
    ...readAttrTokens(attrs, cityKeys),
    ...readAttrTokens(entryAttrs, cityKeys),
    ...readAttrTokens(companyCustom, cityKeys),
    ...(companyAddr?.city ? [companyAddr.city.trim()] : []),
  ].filter(Boolean);

  const uniqueTowns = [...new Set(contactCities)];

  if (!geoFilter) {
    return { matched: true, matchedTowns: uniqueTowns };
  }

  const wantedCities = normalizedSet(geoFilter.cities);
  const wantedRegions = normalizedSet(geoFilter.regions);
  const wantedCountries = normalizedSet(geoFilter.countries);

  if (wantedCities.size > 0) {
    const cityHits = uniqueTowns.filter((c) =>
      wantedCities.has(c.toLowerCase()),
    );
    if (cityHits.length === 0) {
      return { matched: false, matchedTowns: [] };
    }
  }

  if (wantedRegions.size > 0) {
    const regions = [
      ...readAttrTokens(custom, regionKeys),
      ...readAttrTokens(attrs, regionKeys),
      ...readAttrTokens(entryAttrs, regionKeys),
      ...readAttrTokens(companyCustom, regionKeys),
      ...(companyAddr?.region ? [companyAddr.region.trim()] : []),
    ];
    if (!regions.some((r) => wantedRegions.has(r.toLowerCase()))) {
      return { matched: false, matchedTowns: [] };
    }
  }

  if (wantedCountries.size > 0) {
    const countries = [
      ...readAttrTokens(custom, countryKeys),
      ...readAttrTokens(attrs, countryKeys),
      ...readAttrTokens(entryAttrs, countryKeys),
      ...readAttrTokens(companyCustom, countryKeys),
      ...(companyAddr?.country ? [companyAddr.country.trim()] : []),
    ];
    if (!countries.some((c) => wantedCountries.has(c.toLowerCase()))) {
      return { matched: false, matchedTowns: [] };
    }
  }

  const matchedTowns =
    wantedCities.size > 0
      ? uniqueTowns.filter((c) => wantedCities.has(c.toLowerCase()))
      : uniqueTowns;

  return { matched: true, matchedTowns };
}

export interface TagMatchResult {
  readonly matched: boolean;
  readonly matchedTags: string[];
}

export function matchesTagFilter(
  tagFilter: BroadcastTagFilter | null | undefined,
  input: {
    readonly contact: CrmContactRecord;
    readonly listEntryAttributes?: Readonly<Record<string, unknown>> | null;
  },
): TagMatchResult {
  const custom = input.contact.customAttributes as
    | Readonly<Record<string, unknown>>
    | undefined;
  const attrs = input.contact.attributes as
    | Readonly<Record<string, unknown>>
    | undefined;
  const entryAttrs = input.listEntryAttributes;

  const key = tagFilter?.attributeKey ?? "tags";
  const candidateKeys = [key, "tags", "tag", `crm.${key}`, "crm.tags"];
  const rawTags = [
    ...readAttrTokens(custom, candidateKeys),
    ...readAttrTokens(attrs, candidateKeys),
    ...readAttrTokens(entryAttrs, candidateKeys),
  ];
  const dedupedTags = [...new Set(rawTags)];

  if (!tagFilter || tagFilter.tags.length === 0) {
    return { matched: true, matchedTags: dedupedTags };
  }

  const presentLower = new Set(dedupedTags.map((t) => t.toLowerCase()));
  const wanted = tagFilter.tags
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  const hits = wanted.filter((t) => presentLower.has(t.toLowerCase()));

  if (tagFilter.matchMode === "all") {
    return {
      matched: hits.length === wanted.length,
      matchedTags: hits,
    };
  }
  return {
    matched: hits.length > 0,
    matchedTags: hits,
  };
}

function buildRecipientVariables(
  contact: CrmContactRecord,
  company: CrmCompanyRecord | null,
  matchedTowns: readonly string[],
): Record<string, string> {
  const displayName = contact.displayName.trim();
  const firstName = displayName.split(/\s+/)[0] ?? "";
  const custom = contact.customAttributes as
    | Readonly<Record<string, unknown>>
    | undefined;
  const town =
    matchedTowns[0] ??
    readAttrTokens(custom, ["town", "city"])[0] ??
    company?.address?.city?.trim() ??
    "";
  const region =
    readAttrTokens(custom, ["region", "state"])[0] ??
    company?.address?.region?.trim() ??
    "";
  const country =
    readAttrTokens(custom, ["country"])[0] ??
    company?.address?.country?.trim() ??
    "";

  return {
    displayName,
    display_name: displayName,
    firstName,
    first_name: firstName,
    ...(contact.email ? { email: contact.email.trim().toLowerCase() } : {}),
    ...(town ? { town, city: town } : {}),
    ...(region ? { region } : {}),
    ...(country ? { country } : {}),
    ...(company?.name ? { companyName: company.name, company_name: company.name } : {}),
  };
}

function needsCompanyLookup(geoFilter: BroadcastGeoFilter | null | undefined): boolean {
  if (!geoFilter) return false;
  return Boolean(
    (geoFilter.cities && geoFilter.cities.length > 0) ||
      (geoFilter.regions && geoFilter.regions.length > 0) ||
      (geoFilter.countries && geoFilter.countries.length > 0),
  );
}

/**
 * Executes single-domain multi-town CRM audience segmentation strictly outside
 * any database transaction using a restricted `service` principal with
 * `allowedActions` (`crm.listEntry.list`, `crm.contact.search`, `crm.contact.get`,
 * `crm.company.get`). Zero cross-module SQL.
 */
export async function prepareSegmentationSnapshot(
  input: SegmentationSnapshotInput,
): Promise<SegmentationSnapshotResult> {
  const { execute, organizationId, audience } = input;
  const maxContacts = Math.min(Math.max(input.maxContacts ?? 10_000, 1), 50_000);
  const runId = randomUUID();

  const principal = {
    organizationId,
    actor: { kind: "service" as const, id: BROADCASTS_TARGETING_SERVICE },
    permissions: ["customer:read", "person:read"],
    allowedActions: [...BROADCASTS_TARGETING_ALLOWED_ACTIONS],
  };

  const collected: ContactSnapshotItem[] = [];
  const seenContactIds = new Set<string>();

  if (audience.crmListId) {
    let offset = 0;
    const pageLimit = 200;
    while (collected.length < maxContacts) {
      const page = CrmListEntryPage.parse(
        await execute(
          "crm.listEntry.list",
          {
            listId: audience.crmListId,
            ...(audience.crmFilter ? { filter: audience.crmFilter } : {}),
            limit: pageLimit,
            offset,
          },
          principal,
          `broadcasts:seg:list:${runId}:${offset}`,
        ),
      );
      for (const entry of page.rows) {
        if (entry.targetKind !== "contact") continue;
        if (seenContactIds.has(entry.targetId)) continue;
        seenContactIds.add(entry.targetId);
        const contact = ContactRecord.parse(
          await execute(
            "crm.contact.get",
            { id: entry.targetId },
            principal,
            `broadcasts:seg:contact:${runId}:${entry.targetId}`,
          ),
        );
        if (contact.mergedIntoId) continue;
        collected.push({
          contact,
          companyName: null,
          listEntryAttributes: entry.attributes,
        });
        if (collected.length >= maxContacts) break;
      }
      if (page.nextOffset === null || page.rows.length === 0) break;
      offset = page.nextOffset;
    }
  } else {
    let after: string | undefined;
    let pageIndex = 0;
    const pageLimit = 100;
    while (collected.length < maxContacts) {
      const page = ContactSearchPage.parse(
        await execute(
          "crm.contact.search",
          {
            query: "",
            ...(audience.crmFilter ? { filter: audience.crmFilter } : {}),
            limit: pageLimit,
            ...(after ? { after } : {}),
          },
          principal,
          `broadcasts:seg:search:${runId}:${pageIndex}`,
        ),
      );
      for (const row of page.rows) {
        if (row.mergedIntoId) continue;
        if (seenContactIds.has(row.id)) continue;
        seenContactIds.add(row.id);
        collected.push({
          contact: row,
          companyName: row.companyName,
          listEntryAttributes: null,
        });
        if (collected.length >= maxContacts) break;
      }
      if (!page.nextCursor || page.rows.length === 0) break;
      after = page.nextCursor;
      pageIndex += 1;
    }
  }

  const companyCache = new Map<string, CrmCompanyRecord | null>();
  const shouldFetchCompany = needsCompanyLookup(audience.geoFilter);

  const candidates: SegmentedRecipientCandidate[] = [];
  const seenEmails = new Set<string>();

  for (const item of collected) {
    const rawEmail = item.contact.email?.trim().toLowerCase() ?? "";
    if (!rawEmail || !isValidSuppressionEmail(rawEmail)) continue;
    if (seenEmails.has(rawEmail)) continue;

    let company: CrmCompanyRecord | null = null;
    if (shouldFetchCompany && item.contact.companyId) {
      if (companyCache.has(item.contact.companyId)) {
        company = companyCache.get(item.contact.companyId) ?? null;
      } else {
        try {
          company = CompanyRecord.parse(
            await execute(
              "crm.company.get",
              { id: item.contact.companyId },
              principal,
              `broadcasts:seg:company:${runId}:${item.contact.companyId}`,
            ),
          );
        } catch {
          company = null;
        }
        companyCache.set(item.contact.companyId, company);
      }
    }

    const geoMatch = matchesGeoFilter(audience.geoFilter, {
      contact: item.contact,
      company,
      listEntryAttributes: item.listEntryAttributes,
    });
    if (!geoMatch.matched) continue;

    const tagMatch = matchesTagFilter(audience.tagFilter, {
      contact: item.contact,
      listEntryAttributes: item.listEntryAttributes,
    });
    if (!tagMatch.matched) continue;

    seenEmails.add(rawEmail);
    candidates.push(
      SegmentedRecipientCandidate.parse({
        emailNormalized: rawEmail,
        crmContactId: item.contact.id,
        displayName: item.contact.displayName,
        variables: buildRecipientVariables(
          item.contact,
          company,
          geoMatch.matchedTowns,
        ),
        matchedTowns: geoMatch.matchedTowns,
        matchedTags: tagMatch.matchedTags,
      }),
    );
  }

  return {
    audienceId: audience.id,
    totalMatchedCrm: collected.length,
    candidates,
    evaluatedAt: new Date().toISOString(),
  };
}

export interface ConsentEligibilityInput {
  readonly topicKey: string;
  readonly captureFormSlugs: readonly string[];
  readonly requireDoubleOptIn: boolean;
  readonly suppressed: boolean;
  readonly consentRecords: ReadonlyArray<{
    readonly id: string;
    readonly topicKey: string;
    readonly status: "confirmed" | "revoked";
    readonly sourceModule: string | null;
    readonly consentSource: string;
  }>;
}

export type ConsentEligibilityResult =
  | { readonly eligible: true; readonly consentRecordId: string | null }
  | {
      readonly eligible: false;
      readonly reason:
        | "suppressed"
        | "consent_revoked"
        | "no_double_opt_in_consent";
    };

/**
 * Pure consent + suppression gate applied to segmented candidates and verified
 * again inside Chokepoint Tx 1 before dispatch.
 *
 * - Always blocks if suppressed.
 * - Always blocks if any matching topicKey (or wildcard "*") has an active
 *   `revoked` state with no `confirmed` record for that topic.
 * - When `requireDoubleOptIn` is true, requires an active `confirmed` record.
 */
export function evaluateConsentEligibility(
  input: ConsentEligibilityInput,
): ConsentEligibilityResult {
  if (input.suppressed) {
    return { eligible: false, reason: "suppressed" };
  }

  const relevant = input.consentRecords.filter(
    (rec) => rec.topicKey === input.topicKey || rec.topicKey === "*",
  );
  const confirmed = relevant.filter((rec) => {
    if (rec.status !== "confirmed") return false;
    if (input.captureFormSlugs.length > 0) {
      if (rec.sourceModule !== "capture") return false;
      const expectedSources = new Set(
        input.captureFormSlugs.map((slug) => `capture:${slug}`),
      );
      if (!expectedSources.has(rec.consentSource)) return false;
    }
    return true;
  });

  // Always block if there is a revoked consent for this topic/wildcard and no confirmed consent overrides it
  // (or if exact topicKey is revoked with no confirmed exact topicKey).
  const hasRevokedExact = relevant.some(
    (rec) => rec.topicKey === input.topicKey && rec.status === "revoked",
  );
  const hasConfirmedExact = confirmed.some(
    (rec) => rec.topicKey === input.topicKey,
  );
  const hasRevokedWildcard = relevant.some(
    (rec) => rec.topicKey === "*" && rec.status === "revoked",
  );
  const hasConfirmedWildcard = confirmed.some((rec) => rec.topicKey === "*");

  if (
    (hasRevokedExact && !hasConfirmedExact) ||
    (hasRevokedWildcard && !hasConfirmedWildcard && !hasConfirmedExact)
  ) {
    return {
      eligible: false,
      reason: input.requireDoubleOptIn
        ? "no_double_opt_in_consent"
        : "consent_revoked",
    };
  }

  const exactMatch = confirmed.find((rec) => rec.topicKey === input.topicKey);
  const matched = exactMatch ?? confirmed[0] ?? null;

  if (input.requireDoubleOptIn && !matched) {
    return { eligible: false, reason: "no_double_opt_in_consent" };
  }
  return { eligible: true, consentRecordId: matched?.id ?? null };
}
