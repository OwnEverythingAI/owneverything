import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Principal } from "@owneverything/core";
import {
  OUTBOUND_TARGETING_ALLOWED_ACTIONS,
  OUTBOUND_TARGETING_PERMISSIONS,
  prepareTargetsFromCrmList,
} from "./targeting.ts";

const ORG_ID = "org-test-1";
const LIST_ID = "11111111-1111-4111-8111-111111111111";
const COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const CONTACT_1 = "33333333-3333-4333-8333-333333333331";
const CONTACT_2_NO_EMAIL = "33333333-3333-4333-8333-333333333332";
const CONTACT_3_MERGED = "33333333-3333-4333-8333-333333333333";
const CONTACT_4_DUP_EMAIL = "33333333-3333-4333-8333-333333333334";
const CONTACT_5_PAGE2 = "33333333-3333-4333-8333-333333333335";

describe("outbound CRM list targeting", () => {
  it("paginates crm.listEntry.list with restricted service principal and skips merged/email-less/duplicate contacts", async () => {
    const calls: Array<{ name: string; input: unknown; principal: Principal }> = [];

    const nowIso = "2026-06-01T12:00:00.000Z";
    const makeEntry = (idNum: number, contactId: string) => ({
      id: `44444444-4444-4444-8444-44444444440${idNum}`,
      listId: LIST_ID,
      targetKind: "contact",
      targetId: contactId,
      targetTitle: `Contact ${idNum}`,
      targetSubtitle: null,
      stageOptionId: null,
      attributes: {},
      position: idNum,
      createdBy: "user-1",
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const execute = async (
      name: string,
      input: unknown,
      principal: Principal,
    ) => {
      calls.push({ name, input, principal });
      if (name === "crm.list.get") {
        return {
          id: LIST_ID,
          name: "Q2 Prospects",
          slug: "q2_prospects",
          targetKind: "contact",
          targetObjectId: null,
          description: null,
          archivedAt: null,
          version: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
      }
      if (name === "crm.listEntry.list") {
        const { offset } = input as { offset: number };
        if (offset === 0) {
          return {
            rows: [
              makeEntry(1, CONTACT_1),
              makeEntry(2, CONTACT_2_NO_EMAIL),
              makeEntry(3, CONTACT_3_MERGED),
            ],
            nextOffset: 3,
          };
        }
        return {
          rows: [
            makeEntry(4, CONTACT_4_DUP_EMAIL),
            makeEntry(5, CONTACT_5_PAGE2),
          ],
          nextOffset: null,
        };
      }
      if (name === "crm.contact.get") {
        const { id } = input as { id: string };
        const base = {
          companyId: COMPANY_ID,
          attributes: {},
          title: "VP Sales",
          additionalEmails: [],
          phones: [],
          mergedIntoId: null,
          version: 1,
        };
        if (id === CONTACT_1) {
          return { ...base, id, displayName: "Ada\r\nLovelace", email: "Ada@Acme.COM" };
        }
        if (id === CONTACT_2_NO_EMAIL) {
          return { ...base, id, displayName: "No Email", email: null };
        }
        if (id === CONTACT_3_MERGED) {
          return {
            ...base,
            id,
            displayName: "Merged Contact",
            email: "merged@acme.com",
            mergedIntoId: CONTACT_1,
          };
        }
        if (id === CONTACT_4_DUP_EMAIL) {
          return { ...base, id, displayName: "Dup Ada", email: "ada@acme.com" };
        }
        return { ...base, id, displayName: "Grace Hopper", email: "grace@beta.io" };
      }
      if (name === "crm.company.get") {
        return {
          id: COMPANY_ID,
          name: "Acme Labs",
          attributes: {},
          domain: "acme.com",
          industry: null,
          sizeBand: null,
          address: null,
          version: 1,
        };
      }
      throw new Error(`Unexpected action: ${name}`);
    };

    const result = await prepareTargetsFromCrmList({
      execute,
      organizationId: ORG_ID,
      listId: LIST_ID,
    });

    assert.equal(result.targets.length, 2);
    assert.equal(result.skippedCount, 3);
    assert.equal(result.targets[0]?.recipientNormalized, "ada@acme.com");
    assert.equal(result.targets[0]?.recipientDomain, "acme.com");
    assert.equal(result.targets[0]?.variables["firstName"], "AdaLovelace");
    assert.equal(result.targets[0]?.variables["companyName"], "Acme Labs");
    assert.equal(result.targets[1]?.recipientNormalized, "grace@beta.io");

    // Verify restricted service principal was used on every call
    for (const call of calls) {
      assert.deepEqual(call.principal.actor, {
        kind: "service",
        id: "outbound.targeting",
      });
      assert.deepEqual(call.principal.permissions, [
        ...OUTBOUND_TARGETING_PERMISSIONS,
      ]);
      assert.deepEqual(call.principal.allowedActions, [
        ...OUTBOUND_TARGETING_ALLOWED_ACTIONS,
      ]);
    }
  });
});
