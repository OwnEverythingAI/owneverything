import { z } from "zod";
import {
  CompanyRecord,
  ContactRecord,
  CrmList,
  CrmListEntryPage,
} from "@owneverything/contracts";
import { ActionError, type Principal } from "@owneverything/core";
import { OUTBOUND_TARGETING_SERVICE } from "./index.ts";
import { stripVariableControlChars } from "./pacing.ts";
import { extractDomainFromAddress, normalizeEmailAddress } from "./reply-matcher.ts";

export const OUTBOUND_TARGETING_PERMISSIONS = [
  "customer:read",
  "person:read",
] as const;

export const OUTBOUND_TARGETING_ALLOWED_ACTIONS = [
  "crm.list.get",
  "crm.listEntry.list",
  "crm.contact.get",
  "crm.company.get",
  "crm.contact.search",
] as const;

export const CRM_LIST_PAGE_LIMIT = 100;

export type ActionExecuteFn = (
  name: string,
  input: unknown,
  principal: Principal,
  idempotencyKey?: string,
) => Promise<unknown>;

export function createOutboundTargetingPrincipal(
  organizationId: string,
): Principal {
  return {
    organizationId,
    actor: { kind: "service", id: OUTBOUND_TARGETING_SERVICE },
    permissions: [...OUTBOUND_TARGETING_PERMISSIONS],
    allowedActions: [...OUTBOUND_TARGETING_ALLOWED_ACTIONS],
  };
}

export interface ResolvedEnrollmentTarget {
  readonly crmContactId: string;
  readonly crmCompanyId: string | null;
  readonly recipientEmail: string;
  readonly recipientNormalized: string;
  readonly recipientDomain: string;
  readonly variables: Record<string, string>;
}

export interface PreparedTargetingResult {
  readonly targets: readonly ResolvedEnrollmentTarget[];
  readonly skippedCount: number;
}

function buildContactVariables(
  contact: z.infer<typeof ContactRecord>,
  recipientNormalized: string,
  companyName: string | null,
): Record<string, string> {
  const displayName = stripVariableControlChars(contact.displayName).trim();
  const parts = displayName.split(/\s+/).filter(Boolean);
  const firstName = parts[0] ?? "";
  const lastName = parts.length > 1 ? parts.slice(1).join(" ") : "";

  const variables: Record<string, string> = {
    email: recipientNormalized,
    displayName,
    fullName: displayName,
    firstName,
    lastName,
  };
  if (contact.title) {
    variables["title"] = stripVariableControlChars(contact.title).trim();
  }
  if (companyName) {
    variables["companyName"] = stripVariableControlChars(companyName).trim();
  }
  return variables;
}

async function resolveCompanyName(
  execute: ActionExecuteFn,
  principal: Principal,
  companyId: string | null,
  companyNameCache: Map<string, string | null>,
): Promise<string | null> {
  if (!companyId) return null;
  if (companyNameCache.has(companyId)) {
    return companyNameCache.get(companyId) ?? null;
  }
  try {
    const raw = await execute("crm.company.get", { id: companyId }, principal);
    const company = CompanyRecord.parse(raw);
    companyNameCache.set(companyId, company.name);
    return company.name;
  } catch {
    companyNameCache.set(companyId, null);
    return null;
  }
}

async function resolveContactToTarget(
  execute: ActionExecuteFn,
  principal: Principal,
  contactId: string,
  seenContacts: Set<string>,
  seenAddresses: Set<string>,
  companyNameCache: Map<string, string | null>,
): Promise<ResolvedEnrollmentTarget | null> {
  if (seenContacts.has(contactId)) return null;
  seenContacts.add(contactId);

  const rawContact = await execute("crm.contact.get", { id: contactId }, principal);
  const contact = ContactRecord.parse(rawContact);

  // Skip merged contacts and contacts without a valid email address.
  if (contact.mergedIntoId !== null || !contact.email) {
    return null;
  }

  const recipientNormalized = normalizeEmailAddress(contact.email);
  if (!recipientNormalized) {
    return null;
  }
  const recipientDomain = extractDomainFromAddress(recipientNormalized);
  if (!recipientDomain) {
    return null;
  }
  if (seenAddresses.has(recipientNormalized)) {
    return null;
  }
  seenAddresses.add(recipientNormalized);

  const companyName = await resolveCompanyName(
    execute,
    principal,
    contact.companyId,
    companyNameCache,
  );

  return {
    crmContactId: contact.id,
    crmCompanyId: contact.companyId,
    recipientEmail: contact.email,
    recipientNormalized,
    recipientDomain,
    variables: buildContactVariables(contact, recipientNormalized, companyName),
  };
}

/**
 * Resolves CRM list contact targets strictly outside any database transaction (`prepareOutsideTx`)
 * using the restricted `outbound.targeting` service principal and paginated `crm.listEntry.list`.
 */
export async function prepareTargetsFromCrmList(input: {
  readonly execute: ActionExecuteFn;
  readonly organizationId: string;
  readonly listId: string;
  readonly limit?: number;
}): Promise<PreparedTargetingResult> {
  const limit = Math.max(1, Math.min(1000, input.limit ?? 200));
  const principal = createOutboundTargetingPrincipal(input.organizationId);

  const list = CrmList.parse(
    await input.execute("crm.list.get", { id: input.listId }, principal),
  );
  if (list.targetKind !== "contact") {
    throw new ActionError(
      "INVALID_INPUT",
      `CRM list "${list.name}" targets "${list.targetKind}", expected "contact"`,
    );
  }

  const targets: ResolvedEnrollmentTarget[] = [];
  let skippedCount = 0;
  const seenContacts = new Set<string>();
  const seenAddresses = new Set<string>();
  const companyNameCache = new Map<string, string | null>();

  let offset: number | null = 0;
  while (offset !== null && targets.length < limit) {
    const page = CrmListEntryPage.parse(
      await input.execute(
        "crm.listEntry.list",
        {
          listId: input.listId,
          limit: CRM_LIST_PAGE_LIMIT,
          offset,
        },
        principal,
      ),
    );

    for (const entry of page.rows) {
      if (targets.length >= limit) break;
      if (entry.targetKind !== "contact") {
        skippedCount++;
        continue;
      }
      const target = await resolveContactToTarget(
        input.execute,
        principal,
        entry.targetId,
        seenContacts,
        seenAddresses,
        companyNameCache,
      );
      if (target) {
        targets.push(target);
      } else {
        skippedCount++;
      }
    }

    if (page.rows.length === 0 || page.nextOffset === null || page.nextOffset <= offset) {
      break;
    }
    offset = page.nextOffset;
  }

  return { targets, skippedCount };
}

/**
 * Resolves explicit CRM contact IDs strictly outside any database transaction using the
 * restricted `outbound.targeting` service principal.
 */
export async function prepareTargetsFromContactIds(input: {
  readonly execute: ActionExecuteFn;
  readonly organizationId: string;
  readonly contactIds: readonly string[];
}): Promise<PreparedTargetingResult> {
  const principal = createOutboundTargetingPrincipal(input.organizationId);
  const targets: ResolvedEnrollmentTarget[] = [];
  let skippedCount = 0;
  const seenContacts = new Set<string>();
  const seenAddresses = new Set<string>();
  const companyNameCache = new Map<string, string | null>();

  for (const contactId of input.contactIds) {
    const target = await resolveContactToTarget(
      input.execute,
      principal,
      contactId,
      seenContacts,
      seenAddresses,
      companyNameCache,
    );
    if (target) {
      targets.push(target);
    } else {
      skippedCount++;
    }
  }

  return { targets, skippedCount };
}
