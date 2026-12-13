import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { z } from "zod";
import type { CompanyRecord, ContactRecord } from "@owneverything/contracts";
import {
  BROADCASTS_TARGETING_ALLOWED_ACTIONS,
  evaluateConsentEligibility,
  matchesGeoFilter,
  matchesTagFilter,
  prepareSegmentationSnapshot,
  type SegmentationExecuteFn,
} from "./segmentation.ts";

type CrmCompanyRecord = z.infer<typeof CompanyRecord>;
type CrmContactRecord = z.infer<typeof ContactRecord>;

function makeContact(
  overrides: Partial<CrmContactRecord> & { id?: string; displayName?: string },
): CrmContactRecord {
  return {
    id: overrides.id ?? randomUUID(),
    version: 1,
    displayName: overrides.displayName ?? "Reader One",
    email: overrides.email === undefined ? "reader@example.com" : overrides.email,
    companyId: overrides.companyId ?? null,
    attributes: overrides.attributes ?? {},
    title: null,
    additionalEmails: [],
    phones: [],
    mergedIntoId: overrides.mergedIntoId ?? null,
    customAttributes: overrides.customAttributes ?? {},
  };
}

function makeCompany(
  id: string,
  city: string,
  region = "CO",
  country = "US",
): CrmCompanyRecord {
  return {
    id,
    version: 1,
    name: `${city} Co`,
    attributes: {},
    domain: `${city.toLowerCase()}.example.com`,
    industry: null,
    sizeBand: null,
    address: {
      line1: "",
      line2: "",
      city,
      region,
      postalCode: "",
      country,
    },
    customAttributes: {},
  };
}

test("matchesGeoFilter and matchesTagFilter segment multi-town audiences cleanly", () => {
  const goldenContact = makeContact({
    email: "golden@example.com",
    customAttributes: { town: "Golden", tags: ["events", "outdoors"] },
  });
  const boulderCompany = makeCompany(randomUUID(), "Boulder", "CO", "US");
  const boulderContact = makeContact({
    email: "boulder@example.com",
    companyId: boulderCompany.id,
    customAttributes: { tags: "events, dining" },
  });
  const denverContact = makeContact({
    email: "denver@example.com",
    customAttributes: { town: "Denver", tags: ["outdoors"] },
  });

  const geoFilter = { cities: ["Golden", "Boulder"], countries: ["US"] };
  const citiesOnly = { cities: ["Golden", "Boulder"] };
  assert.equal(matchesGeoFilter(citiesOnly, { contact: goldenContact }).matched, true);
  assert.equal(
    matchesGeoFilter(geoFilter, {
      contact: boulderContact,
      company: boulderCompany,
    }).matched,
    true,
  );
  assert.equal(matchesGeoFilter(citiesOnly, { contact: denverContact }).matched, false);

  assert.equal(
    matchesTagFilter(
      { tags: ["events", "hiking"], matchMode: "any" },
      { contact: goldenContact },
    ).matched,
    true,
  );
  assert.equal(
    matchesTagFilter(
      { tags: ["events", "hiking"], matchMode: "all" },
      { contact: goldenContact },
    ).matched,
    false,
  );
  assert.equal(
    matchesTagFilter(
      { tags: ["events", "dining"], matchMode: "all" },
      { contact: boulderContact },
    ).matched,
    true,
  );
});

test("prepareSegmentationSnapshot paginates CRM search and list entries with restricted service principal and deduplicates", async () => {
  const cGolden = makeContact({
    id: "00000000-0000-4000-8000-000000000001",
    displayName: "Alice Golden",
    email: "Alice@Example.com",
    customAttributes: { town: "Golden", tags: ["weekly"] },
  });
  const cBoulderCompanyId = "00000000-0000-4000-8000-000000000099";
  const cBoulder = makeContact({
    id: "00000000-0000-4000-8000-000000000002",
    displayName: "Bob Boulder",
    email: "bob@example.com",
    companyId: cBoulderCompanyId,
    customAttributes: { tags: ["weekly", "outdoors"] },
  });
  const cDuplicateEmail = makeContact({
    id: "00000000-0000-4000-8000-000000000003",
    displayName: "Alice Dup",
    email: "alice@example.com",
    customAttributes: { town: "Golden", tags: ["weekly"] },
  });
  const cMerged = makeContact({
    id: "00000000-0000-4000-8000-000000000004",
    displayName: "Merged Contact",
    email: "merged@example.com",
    mergedIntoId: cGolden.id,
    customAttributes: { town: "Golden", tags: ["weekly"] },
  });
  const cNoEmail = makeContact({
    id: "00000000-0000-4000-8000-000000000005",
    displayName: "No Email",
    email: null,
    customAttributes: { town: "Golden", tags: ["weekly"] },
  });

  const calls: Array<{ action: string; principal: unknown }> = [];
  const execute: SegmentationExecuteFn = async (
    action,
    input,
    principal,
  ) => {
    calls.push({ action, principal });
    assert.deepEqual(principal.allowedActions, [
      ...BROADCASTS_TARGETING_ALLOWED_ACTIONS,
    ]);
    assert.equal(principal.actor.kind, "service");

    if (action === "crm.contact.search") {
      const payload = input as { after?: string };
      if (!payload.after) {
        return {
          rows: [
            { ...cGolden, companyName: null },
            { ...cBoulder, companyName: "Boulder Co" },
          ],
          nextCursor: cBoulder.id,
          nextOffset: 2,
        };
      }
      return {
        rows: [
          { ...cDuplicateEmail, companyName: null },
          { ...cMerged, companyName: null },
          { ...cNoEmail, companyName: null },
        ],
        nextCursor: null,
        nextOffset: null,
      };
    }

    if (action === "crm.company.get") {
      return makeCompany(cBoulderCompanyId, "Boulder");
    }

    if (action === "crm.listEntry.list") {
      return {
        rows: [
          {
            id: randomUUID(),
            listId: "00000000-0000-4000-8000-000000000100",
            targetKind: "contact",
            targetId: cGolden.id,
            targetTitle: cGolden.displayName,
            targetSubtitle: cGolden.email,
            stageOptionId: null,
            attributes: { town: "Golden", tags: ["weekly"] },
            position: 0,
            createdBy: "user_1",
            version: 1,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
          {
            id: randomUUID(),
            listId: "00000000-0000-4000-8000-000000000100",
            targetKind: "company",
            targetId: cBoulderCompanyId,
            targetTitle: "Boulder Co",
            targetSubtitle: null,
            stageOptionId: null,
            attributes: {},
            position: 1,
            createdBy: "user_1",
            version: 1,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        ],
        nextOffset: null,
      };
    }

    if (action === "crm.contact.get") {
      return cGolden;
    }

    throw new Error(`Unexpected action ${action}`);
  };

  const searchSnapshot = await prepareSegmentationSnapshot({
    execute,
    organizationId: "org_1",
    audience: {
      id: "00000000-0000-4000-8000-000000000200",
      topicKey: "front-range",
      crmListId: null,
      crmFilter: null,
      geoFilter: { cities: ["Golden", "Boulder"] },
      tagFilter: { tags: ["weekly"], matchMode: "all" },
      captureFormSlugs: [],
      requireDoubleOptIn: true,
    },
  });

  assert.equal(searchSnapshot.candidates.length, 2);
  assert.deepEqual(
    searchSnapshot.candidates.map((c) => c.emailNormalized),
    ["alice@example.com", "bob@example.com"],
  );
  assert.equal(searchSnapshot.candidates[0]?.variables["first_name"], "Alice");
  assert.equal(searchSnapshot.candidates[1]?.variables["town"], "Boulder");

  const listSnapshot = await prepareSegmentationSnapshot({
    execute,
    organizationId: "org_1",
    audience: {
      id: "00000000-0000-4000-8000-000000000201",
      topicKey: "golden",
      crmListId: "00000000-0000-4000-8000-000000000100",
      crmFilter: null,
      geoFilter: { cities: ["Golden"] },
      tagFilter: null,
      captureFormSlugs: [],
      requireDoubleOptIn: true,
    },
  });
  assert.equal(listSnapshot.candidates.length, 1);
  assert.equal(listSnapshot.candidates[0]?.emailNormalized, "alice@example.com");
  assert.ok(calls.some((c) => c.action === "crm.listEntry.list"));
});

test("evaluateConsentEligibility enforces suppression, revocation, and double opt-in consent", () => {
  const suppressed = evaluateConsentEligibility({
    topicKey: "co-golden",
    captureFormSlugs: [],
    requireDoubleOptIn: true,
    suppressed: true,
    consentRecords: [
      {
        id: "c1",
        topicKey: "co-golden",
        status: "confirmed",
        sourceModule: "capture",
        consentSource: "capture:golden-events",
      },
    ],
  });
  assert.deepEqual(suppressed, { eligible: false, reason: "suppressed" });

  const missingDoi = evaluateConsentEligibility({
    topicKey: "co-golden",
    captureFormSlugs: [],
    requireDoubleOptIn: true,
    suppressed: false,
    consentRecords: [
      {
        id: "c1",
        topicKey: "co-golden",
        status: "revoked",
        sourceModule: "capture",
        consentSource: "capture:golden-events",
      },
    ],
  });
  assert.deepEqual(missingDoi, {
    eligible: false,
    reason: "no_double_opt_in_consent",
  });

  // Even when requireDoubleOptIn is false, a revoked consent record MUST block!
  const revokedLegacy = evaluateConsentEligibility({
    topicKey: "co-golden",
    captureFormSlugs: [],
    requireDoubleOptIn: false,
    suppressed: false,
    consentRecords: [
      {
        id: "c1",
        topicKey: "co-golden",
        status: "revoked",
        sourceModule: "capture",
        consentSource: "capture:golden-events",
      },
    ],
  });
  assert.deepEqual(revokedLegacy, {
    eligible: false,
    reason: "consent_revoked",
  });

  const slugMismatch = evaluateConsentEligibility({
    topicKey: "co-golden",
    captureFormSlugs: ["golden-events"],
    requireDoubleOptIn: true,
    suppressed: false,
    consentRecords: [
      {
        id: "c1",
        topicKey: "co-golden",
        status: "confirmed",
        sourceModule: "capture",
        consentSource: "capture:other-form",
      },
    ],
  });
  assert.deepEqual(slugMismatch, {
    eligible: false,
    reason: "no_double_opt_in_consent",
  });

  const exactPreferred = evaluateConsentEligibility({
    topicKey: "co-golden",
    captureFormSlugs: ["golden-events"],
    requireDoubleOptIn: true,
    suppressed: false,
    consentRecords: [
      {
        id: "c_wild",
        topicKey: "*",
        status: "confirmed",
        sourceModule: "capture",
        consentSource: "capture:golden-events",
      },
      {
        id: "c_exact",
        topicKey: "co-golden",
        status: "confirmed",
        sourceModule: "capture",
        consentSource: "capture:golden-events",
      },
    ],
  });
  assert.deepEqual(exactPreferred, {
    eligible: true,
    consentRecordId: "c_exact",
  });
});
