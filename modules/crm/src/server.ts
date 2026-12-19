import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { and, arrayOverlaps, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  CompanyDuplicates,
  CompanyRecord,
  ContactDuplicates,
  ContactMerge,
  ContactRecord,
  CreateCompany,
  CreateContact,
  DealFields,
  DealPatchFields,
  DealRecord,
  FindCompanyDuplicates,
  FindContactDuplicates,
  ListRecords,
  MergeContacts,
  UpdateCompany,
  UpdateContact,
  UpdateDeal,
} from "@owneverything/contracts";
import {
  ActionError,
  ConfigurationRegistry,
  companies,
  contacts,
  isWorkspaceMember,
  type ActionRegistry,
  type AttributeRegistry,
  type ActionContext,
  type EventBus,
  type ServerPlugin,
} from "@owneverything/core";
import {
  activities,
  companyProfiles,
  contactCompanyHistory,
  contactProfiles,
  dealContacts,
  deals,
  recordLinks,
} from "./schema.ts";
import { registerCrmQueries } from "./queries.ts";
import { currentPipeline, installPipeline } from "./pipeline.ts";
import { installActivities } from "./activities.ts";
import { installTimeline } from "./timeline.ts";
import { installDealViews } from "./views.ts";
import {
  installCustomObjectsAndAttributes,
  syncAttributeValues,
  validateAndMergeCustomAttributes,
} from "./custom-attributes.ts";
import { installLists } from "./lists.ts";
import { installCsv } from "./csv.ts";
import { installEnrichment } from "./enrichment.ts";
import { installIngest } from "./ingest.ts";
import {
  companyColumns,
  companyProfileJoin,
  contactColumns,
  contactProfileJoin,
  domainKey,
  emailKey,
  familyOf,
  hydrateDeals,
  loadCompany,
  loadContact,
  loadDeal,
  SYSTEM_OBJECT_IDS,
  toCompany,
  toContact,
} from "./records.ts";
import {
  lockPipeline,
  publishChanged,
  requireCrmReader,
  stale,
} from "./shared.ts";

/** Records a contact or deal mutation touched (ADR 0060), with its company. */
const contactTouches = (
  _: unknown,
  contact: { id: string; companyId: string | null },
) => [
  { module: "crm", type: "contact", id: contact.id },
  contact.companyId ? { module: "crm", type: "company", id: contact.companyId } : null,
];
const dealTouches = (_: unknown, deal: { id: string; companyId: string }) => [
  { module: "crm", type: "deal", id: deal.id },
  { module: "crm", type: "company", id: deal.companyId },
];
export { deals, crmAttributeValues, crmEnrichmentJobs } from "./schema.ts";
export {
  escapeCsvFormula,
  parseRfc4180Csv,
  serializeRfc4180Csv,
} from "./csv.ts";
export { createBuiltinCrmEnrichmentAdapter } from "./enrichment.ts";
export {
  createCsvCrmEnrichmentAdapter,
  createGooglePlacesCrmEnrichmentAdapter,
  createMultiCrmEnrichmentAdapter,
} from "./enrichment-adapters.ts";

export interface CrmConfig {
  readonly googlePlacesApiKey?: string | undefined;
}

type Install = Parameters<ServerPlugin["install"]>[0];

/** All CRM entry points use the public action contract, including first-party calls. */
export function registerCrmActions(
  registry: ActionRegistry,
  attributes: AttributeRegistry,
  bus: EventBus,
  context: Partial<
    Pick<Install, "configurations" | "workers" | "ports" | "execute">
  > &
    CrmConfig = {},
) {
  const install = {
    actions: registry,
    attributes,
    bus,
    configurations: context.configurations ?? ignoredConfigurations(),
    workers: context.workers,
    ports: context.ports,
    execute: context.execute,
  } as Install;
  registerCrmQueries(registry);
  installPipeline(install);
  installActivities(install);
  installTimeline(install);
  installDealViews(install);
  installCustomObjectsAndAttributes(install);
  installLists(install);
  installCsv(install);
  installEnrichment({
    ...install,
    googlePlacesApiKey: context.googlePlacesApiKey,
  });
  installIngest(install);
  const changed = (ctx: ActionContext, entity: string, record: { id: string; version: number }) =>
    publishChanged(bus, ctx, entity, record);
  async function checkCompany(context: ActionContext, id: string | null) {
    if (!id) return;
    const [company] = await context.tx
      .select({ id: companies.id })
      .from(companies)
      .where(
        and(
          eq(companies.organizationId, context.organizationId),
          eq(companies.id, id),
        ),
      );
    if (!company)
      throw new ActionError(
        "INVALID_INPUT",
        "Company is not available in this workspace",
      );
  }
  async function checkContacts(context: ActionContext, ids: (string | null)[]) {
    const wanted = [...new Set(ids.filter((id): id is string => !!id))];
    if (!wanted.length) return;
    const found = await context.tx
      .select({ id: contacts.id, mergedIntoId: contactProfiles.mergedIntoId })
      .from(contacts)
      .leftJoin(contactProfiles, contactProfileJoin)
      .where(
        and(
          eq(contacts.organizationId, context.organizationId),
          inArray(contacts.id, wanted),
        ),
      );
    if (found.length !== wanted.length)
      throw new ActionError(
        "INVALID_INPUT",
        "Contact is not available in this workspace",
      );
    if (found.some((row) => row.mergedIntoId))
      throw new ActionError(
        "INVALID_INPUT",
        "A merged contact cannot be linked; choose the surviving contact",
      );
  }

  /* Companies */

  async function companyDuplicates(ctx: ActionContext, domain: string, excludeId?: string) {
    const key = domainKey(domain);
    if (!key) return [];
    const rows = await ctx.tx
      .select(companyColumns)
      .from(companies)
      .innerJoin(companyProfiles, companyProfileJoin)
      .where(
        and(
          eq(companies.organizationId, ctx.organizationId),
          eq(companyProfiles.domainKey, key),
          excludeId ? ne(companies.id, excludeId) : undefined,
        ),
      )
      .orderBy(companies.id)
      .limit(10);
    return rows.map(toCompany);
  }
  async function saveCompanyProfile(
    ctx: ActionContext,
    companyId: string,
    input: Omit<z.infer<typeof UpdateCompany>, "id" | "expectedVersion">,
    isCreate = false,
  ) {
    const [existing] = await ctx.tx
      .select()
      .from(companyProfiles)
      .where(
        and(
          eq(companyProfiles.organizationId, ctx.organizationId),
          eq(companyProfiles.companyId, companyId),
        ),
      );
    const shouldSyncCustom = input.customAttributes !== undefined || isCreate;
    const customResult = shouldSyncCustom
      ? await validateAndMergeCustomAttributes(
          ctx.tx,
          ctx.organizationId,
          "object",
          SYSTEM_OBJECT_IDS.company,
          existing?.attributes ?? {},
          input.customAttributes,
          { enforceRequired: isCreate },
        )
      : null;
    const domain = input.domain === undefined ? (existing?.domain ?? null) : input.domain;
    const values = {
      domain,
      domainKey: domain ? domainKey(domain) : null,
      industry:
        input.industry === undefined ? (existing?.industry ?? null) : input.industry || null,
      sizeBand:
        input.sizeBand === undefined ? (existing?.sizeBand ?? null) : input.sizeBand,
      address:
        input.address === undefined ? (existing?.address ?? null) : input.address,
      phone:
        input.phone === undefined ? (existing?.phone ?? null) : input.phone || null,
      placeId:
        input.placeId === undefined ? (existing?.placeId ?? null) : input.placeId || null,
      description:
        input.description === undefined
          ? (existing?.description ?? null)
          : input.description || null,
      attributes: customResult ? customResult.merged : (existing?.attributes ?? {}),
    };
    await ctx.tx
      .insert(companyProfiles)
      .values({ organizationId: ctx.organizationId, companyId, ...values })
      .onConflictDoUpdate({
        target: [companyProfiles.organizationId, companyProfiles.companyId],
        set: values,
      });
    if (customResult) {
      await syncAttributeValues(
        ctx.tx,
        ctx.organizationId,
        "company",
        companyId,
        customResult.allDefs,
        customResult.merged,
      );
    }
  }
  registry.register("crm", {
    name: "crm.company.create",
    description:
      "Create a company (shared customer record) with optional CRM profile fields. onDuplicate: reject fails with CONFLICT when the normalized domain exists.",
    permission: "customer:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: CreateCompany,
    output: CompanyRecord,
    touches: (_, c) => [{ module: "crm", type: "company", id: c.id }],
    validate: (input) => attributes.validate("company", input.attributes),
    handler: async (input, ctx) => {
      if (
        input.onDuplicate === "reject" &&
        input.domain &&
        (await companyDuplicates(ctx, input.domain)).length
      )
        throw new ActionError(
          "CONFLICT",
          "A company with this domain already exists",
        );
      const id = randomUUID();
      await ctx.tx.insert(companies).values({
        organizationId: ctx.organizationId,
        id,
        name: input.name,
        attributes: input.attributes,
      });
      await saveCompanyProfile(ctx, id, input, true);
      const result = (await loadCompany(ctx.tx, ctx.organizationId, id))!;
      await changed(ctx, "company", result);
      return result;
    },
  });
  registry.register("crm", {
    name: "crm.company.update",
    description:
      "Replace company fields using an expected version. Omitted profile fields keep their stored values.",
    permission: "customer:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: UpdateCompany,
    output: CompanyRecord,
    touches: (_, c) => [{ module: "crm", type: "company", id: c.id }],
    validate: (input) => {
      if (input.attributes !== undefined)
        attributes.validate("company", input.attributes);
    },
    handler: async ({ id, expectedVersion, ...input }, ctx) => {
      const [row] = await ctx.tx
        .update(companies)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.attributes !== undefined
            ? { attributes: input.attributes }
            : {}),
          version: sql`${companies.version} + 1`,
        })
        .where(
          and(
            eq(companies.organizationId, ctx.organizationId),
            eq(companies.id, id),
            eq(companies.version, expectedVersion),
          ),
        )
        .returning({ id: companies.id });
      if (!row) stale();
      await saveCompanyProfile(ctx, id, input);
      const result = (await loadCompany(ctx.tx, ctx.organizationId, id))!;
      await changed(ctx, "company", result);
      return result;
    },
  });
  registry.register("crm", {
    name: "crm.company.list",
    description:
      "List companies ordered by ID; pass the final ID as after to continue.",
    permission: "customer:read",
    mutation: false,
    riskTier: "read",
    input: ListRecords,
    output: z.array(CompanyRecord),
    handler: async (input, ctx) =>
      (
        await ctx.tx
          .select(companyColumns)
          .from(companies)
          .leftJoin(companyProfiles, companyProfileJoin)
          .where(
            and(
              eq(companies.organizationId, ctx.organizationId),
              input.after ? gt(companies.id, input.after) : undefined,
            ),
          )
          .orderBy(companies.id)
          .limit(input.limit)
      ).map(toCompany),
  });
  registry.register("crm", {
    name: "crm.company.duplicates",
    description:
      "Find companies whose normalized domain matches. Use before creating to confirm a possible duplicate.",
    permission: "customer:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: FindCompanyDuplicates,
    output: CompanyDuplicates,
    authorize: requireCrmReader,
    handler: async (input, ctx) => ({
      matches: await companyDuplicates(ctx, input.domain, input.excludeId),
    }),
  });

  /* Contacts */

  async function contactDuplicates(ctx: ActionContext, emails: string[], excludeId?: string) {
    const keys = [...new Set(emails.map(emailKey))];
    if (!keys.length) return [];
    const rows = await ctx.tx
      .select(contactColumns)
      .from(contacts)
      .leftJoin(contactProfiles, contactProfileJoin)
      .where(
        and(
          eq(contacts.organizationId, ctx.organizationId),
          isNull(contactProfiles.mergedIntoId),
          excludeId ? ne(contacts.id, excludeId) : undefined,
          or(
            inArray(sql`lower(${contacts.email})`, keys),
            arrayOverlaps(contactProfiles.emailKeys, keys),
          ),
        ),
      )
      .orderBy(contacts.id)
      .limit(10);
    return rows.map(toContact);
  }
  async function saveContactProfile(
    ctx: ActionContext,
    contactId: string,
    email: string | null,
    input: Omit<z.infer<typeof UpdateContact>, "id" | "expectedVersion">,
    isCreate = false,
  ) {
    const [existing] = await ctx.tx
      .select()
      .from(contactProfiles)
      .where(
        and(
          eq(contactProfiles.organizationId, ctx.organizationId),
          eq(contactProfiles.contactId, contactId),
        ),
      );
    const shouldSyncCustom = input.customAttributes !== undefined || isCreate;
    const customResult = shouldSyncCustom
      ? await validateAndMergeCustomAttributes(
          ctx.tx,
          ctx.organizationId,
          "object",
          SYSTEM_OBJECT_IDS.contact,
          existing?.attributes ?? {},
          input.customAttributes,
          { enforceRequired: isCreate },
        )
      : null;
    const additionalEmails =
      input.additionalEmails ?? existing?.additionalEmails ?? [];
    const values = {
      title: input.title === undefined ? (existing?.title ?? null) : input.title || null,
      additionalEmails,
      phones: input.phones ?? existing?.phones ?? [],
      emailKeys: [
        ...new Set(
          [email, ...additionalEmails.map((e) => e.address)]
            .filter((value): value is string => !!value)
            .map(emailKey),
        ),
      ],
      attributes: customResult ? customResult.merged : (existing?.attributes ?? {}),
    };
    await ctx.tx
      .insert(contactProfiles)
      .values({ organizationId: ctx.organizationId, contactId, ...values })
      .onConflictDoUpdate({
        target: [contactProfiles.organizationId, contactProfiles.contactId],
        set: values,
      });
    if (customResult) {
      await syncAttributeValues(
        ctx.tx,
        ctx.organizationId,
        "contact",
        contactId,
        customResult.allDefs,
        customResult.merged,
      );
    }
  }
  async function recordCompanyChange(
    ctx: ActionContext,
    contactId: string,
    from: string | null,
    to: string | null,
  ) {
    if (from === to) return;
    await ctx.tx.insert(contactCompanyHistory).values({
      organizationId: ctx.organizationId,
      id: randomUUID(),
      contactId,
      fromCompanyId: from,
      toCompanyId: to,
      actor: ctx.actor,
      changedAt: new Date(),
    });
  }
  registry.register("crm", {
    name: "crm.contact.create",
    description:
      "Create a person, optionally linked to a company, with title, additional emails and phones. onDuplicate: reject fails with CONFLICT when any email is already used.",
    permission: "person:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: CreateContact,
    output: ContactRecord,
    touches: contactTouches,
    validate: (input) => attributes.validate("contact", input.attributes),
    handler: async (input, ctx) => {
      await checkCompany(ctx, input.companyId);
      const emails = [
        input.email,
        ...(input.additionalEmails ?? []).map((e) => e.address),
      ].filter((value): value is string => !!value);
      if (
        input.onDuplicate === "reject" &&
        (await contactDuplicates(ctx, emails)).length
      )
        throw new ActionError(
          "CONFLICT",
          "A contact with this email address already exists",
        );
      const id = randomUUID();
      await ctx.tx.insert(contacts).values({
        organizationId: ctx.organizationId,
        id,
        displayName: input.displayName,
        email: input.email,
        companyId: input.companyId,
        attributes: input.attributes,
      });
      await saveContactProfile(ctx, id, input.email, input, true);
      await recordCompanyChange(ctx, id, null, input.companyId);
      const result = (await loadContact(ctx.tx, ctx.organizationId, id))!;
      await changed(ctx, "contact", result);
      return result;
    },
  });
  registry.register("crm", {
    name: "crm.contact.update",
    description:
      "Replace person fields using an expected version. Omitted profile fields keep their stored values; company changes are kept as history.",
    permission: "person:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: UpdateContact,
    output: ContactRecord,
    touches: contactTouches,
    validate: (input) => {
      if (input.attributes !== undefined)
        attributes.validate("contact", input.attributes);
    },
    handler: async ({ id, expectedVersion, ...input }, ctx) => {
      if (input.companyId !== undefined)
        await checkCompany(ctx, input.companyId);
      const [old] = await ctx.tx
        .select({ version: contacts.version, companyId: contacts.companyId })
        .from(contacts)
        .where(and(eq(contacts.organizationId, ctx.organizationId), eq(contacts.id, id)))
        .for("update");
      if (!old || old.version !== expectedVersion) stale();
      const current = await loadContact(ctx.tx, ctx.organizationId, id);
      if (current?.mergedIntoId)
        throw new ActionError(
          "CONFLICT",
          "This contact was merged; edit the surviving contact",
        );
      await ctx.tx
        .update(contacts)
        .set({
          ...(input.displayName !== undefined
            ? { displayName: input.displayName }
            : {}),
          ...(input.email !== undefined ? { email: input.email } : {}),
          ...(input.companyId !== undefined
            ? { companyId: input.companyId }
            : {}),
          ...(input.attributes !== undefined
            ? { attributes: input.attributes }
            : {}),
          version: expectedVersion + 1,
        })
        .where(and(eq(contacts.organizationId, ctx.organizationId), eq(contacts.id, id)));
      await saveContactProfile(
        ctx,
        id,
        input.email === undefined ? (current?.email ?? null) : input.email,
        input,
      );
      if (input.companyId !== undefined)
        await recordCompanyChange(ctx, id, old.companyId, input.companyId);
      const result = (await loadContact(ctx.tx, ctx.organizationId, id))!;
      await changed(ctx, "contact", result);
      return result;
    },
  });
  registry.register("crm", {
    name: "crm.contact.list",
    description:
      "List people ordered by ID; pass the final ID as after to continue.",
    permission: "person:read",
    mutation: false,
    riskTier: "read",
    input: ListRecords,
    output: z.array(ContactRecord),
    handler: async (input, ctx) =>
      (
        await ctx.tx
          .select(contactColumns)
          .from(contacts)
          .leftJoin(contactProfiles, contactProfileJoin)
          .where(
            and(
              eq(contacts.organizationId, ctx.organizationId),
              input.after ? gt(contacts.id, input.after) : undefined,
            ),
          )
          .orderBy(contacts.id)
          .limit(input.limit)
      ).map(toContact),
  });
  registry.register("crm", {
    name: "crm.contact.duplicates",
    description:
      "Find unmerged contacts using any of these email addresses (primary or additional). Use before creating to confirm a possible duplicate.",
    permission: "person:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: FindContactDuplicates,
    output: ContactDuplicates,
    authorize: requireCrmReader,
    handler: async (input, ctx) => ({
      matches: await contactDuplicates(ctx, input.emails, input.excludeId),
    }),
  });
  registry.register("crm", {
    name: "crm.contact.merge",
    description:
      "Merge one contact into another with expected versions on both. Deals, roles, activities and links move to the target; the source ID stays resolvable and points to it.",
    permission: "person:write",
    mutation: true,
    riskTier: "admin",
    governanceCategories: ["destructive"],
    input: MergeContacts,
    output: ContactMerge,
    authorize: async (_input, ctx) => {
      if (!ctx.permissions.includes("deal:write"))
        throw new ActionError("FORBIDDEN", "Missing permission: deal:write");
    },
    handler: async (input, ctx) => {
      const locked = await ctx.tx
        .select({ id: contacts.id, version: contacts.version })
        .from(contacts)
        .where(
          and(
            eq(contacts.organizationId, ctx.organizationId),
            inArray(contacts.id, [input.sourceId, input.targetId]),
          ),
        )
        .orderBy(contacts.id)
        .for("update");
      const version = (id: string) => locked.find((row) => row.id === id)?.version;
      if (
        version(input.sourceId) !== input.sourceVersion ||
        version(input.targetId) !== input.targetVersion
      )
        stale();
      const source = (await loadContact(ctx.tx, ctx.organizationId, input.sourceId))!;
      const target = (await loadContact(ctx.tx, ctx.organizationId, input.targetId))!;
      if (source.mergedIntoId || target.mergedIntoId)
        throw new ActionError("CONFLICT", "One of these contacts is already merged");
      const org = ctx.organizationId;
      await lockPipeline(ctx);
      const moved = await ctx.tx
        .update(deals)
        .set({ contactId: target.id, version: sql`${deals.version} + 1` })
        .where(and(eq(deals.organizationId, org), eq(deals.contactId, source.id)))
        .returning({ id: deals.id, version: deals.version });
      // A deal where both contacts held a role keeps the target's role.
      await ctx.tx.execute(sql`
        delete from ${dealContacts} s using ${dealContacts} t
        where s.organization_id = ${org} and t.organization_id = ${org}
          and s.deal_id = t.deal_id and s.contact_id = ${source.id} and t.contact_id = ${target.id}`);
      const roleDeals = await ctx.tx
        .update(dealContacts)
        .set({ contactId: target.id })
        .where(and(eq(dealContacts.organizationId, org), eq(dealContacts.contactId, source.id)))
        .returning({ dealId: dealContacts.dealId });
      const touched = new Map(moved.map((d) => [d.id, d.version]));
      for (const { dealId } of roleDeals)
        if (!touched.has(dealId)) {
          const [bumped] = await ctx.tx
            .update(deals)
            .set({ version: sql`${deals.version} + 1` })
            .where(and(eq(deals.organizationId, org), eq(deals.id, dealId)))
            .returning({ id: deals.id, version: deals.version });
          touched.set(bumped!.id, bumped!.version);
        }
      await ctx.tx
        .update(activities)
        .set({ subjectId: target.id })
        .where(
          and(
            eq(activities.organizationId, org),
            eq(activities.subjectType, "contact"),
            eq(activities.subjectId, source.id),
          ),
        );
      await ctx.tx.execute(sql`
        update ${activities} set participant_ids = (
          select coalesce(array_agg(distinct p), '{}') from unnest(array_replace(participant_ids, ${source.id}::uuid, ${target.id}::uuid)) p
        ) where organization_id = ${org} and ${source.id}::uuid = any(participant_ids)`);
      await ctx.tx.execute(sql`
        update ${activities} set content = jsonb_set(content, '{participantIds}', to_jsonb(participant_ids))
        where organization_id = ${org} and content ? 'participantIds' and ${target.id}::uuid = any(participant_ids)`);
      // Links already on the target win; the rest move.
      await ctx.tx.execute(sql`
        delete from ${recordLinks} s using ${recordLinks} t
        where s.organization_id = ${org} and t.organization_id = ${org}
          and s.subject_type = 'contact' and t.subject_type = 'contact'
          and s.subject_id = ${source.id} and t.subject_id = ${target.id}
          and s.target_module = t.target_module and s.target_type = t.target_type and s.target_id = t.target_id`);
      await ctx.tx
        .update(recordLinks)
        .set({ subjectId: target.id })
        .where(
          and(
            eq(recordLinks.organizationId, org),
            eq(recordLinks.subjectType, "contact"),
            eq(recordLinks.subjectId, source.id),
          ),
        );
      await ctx.tx
        .update(contactCompanyHistory)
        .set({ contactId: target.id })
        .where(
          and(
            eq(contactCompanyHistory.organizationId, org),
            eq(contactCompanyHistory.contactId, source.id),
          ),
        );
      const extra = [
        source.email,
        ...source.additionalEmails.map((e) => e.address),
      ].filter(
        (address): address is string =>
          !!address &&
          emailKey(address) !== emailKey(target.email ?? "") &&
          !target.additionalEmails.some((e) => emailKey(e.address) === emailKey(address)),
      );
      await saveContactProfile(ctx, target.id, target.email, {
        additionalEmails: [
          ...target.additionalEmails,
          ...[...new Set(extra.map(emailKey))].map((address) => ({
            address,
            label: "merged",
          })),
        ].slice(0, 10),
        phones: [
          ...target.phones,
          ...source.phones.filter((p) => !target.phones.some((t) => t.number === p.number)),
        ].slice(0, 10),
      });
      await ctx.tx
        .update(contactProfiles)
        .set({ mergedIntoId: target.id, mergedAt: new Date(), emailKeys: [] })
        .where(
          and(eq(contactProfiles.organizationId, org), eq(contactProfiles.contactId, source.id)),
        );
      for (const id of [source.id, target.id])
        await ctx.tx
          .update(contacts)
          .set({ version: sql`${contacts.version} + 1` })
          .where(and(eq(contacts.organizationId, org), eq(contacts.id, id)));
      const result = ContactMerge.parse({
        source: await loadContact(ctx.tx, org, source.id),
        target: await loadContact(ctx.tx, org, target.id),
        movedDeals: moved.length,
      });
      await changed(ctx, "contact", result.source);
      await changed(ctx, "contact", result.target);
      for (const [id, v] of touched) await changed(ctx, "deal", { id, version: v });
      await bus.publish(
        {
          id: randomUUID(),
          type: "crm.contact.merged",
          organizationId: org,
          actor: ctx.actor,
          aggregateId: source.id,
          occurredAt: new Date().toISOString(),
          payload: { sourceId: source.id, targetId: target.id },
        },
        { tx: ctx.tx },
      );
      return result;
    },
  });

  /* Deals */

  async function dealEvents(
    ctx: ActionContext,
    result: z.infer<typeof DealRecord>,
    previousStage?: string,
  ) {
    await changed(ctx, "deal", result);
    if (result.stage === "won" && previousStage !== "won")
      await bus.publish(
        {
          id: randomUUID(),
          type: DealWon.type,
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          aggregateId: result.id,
          occurredAt: new Date().toISOString(),
          // Parse with the shared schema so the publisher cannot drift from subscribers.
          payload: DealWon.payload.parse({
            dealId: result.id,
            customerId: result.companyId,
            valueMinor: result.valueMinor,
            currency: result.currency,
          }),
        },
        { tx: ctx.tx },
      );
  }
  /** Resolve stage, owner, lost reason and roles against the current pipeline. */
  async function dealValues(
    ctx: ActionContext,
    input: z.infer<typeof DealFields> | z.infer<typeof DealPatchFields>,
    old: z.infer<typeof DealRecord> | null,
  ) {
    const companyId = input.companyId ?? old!.companyId;
    if (input.companyId !== undefined) await checkCompany(ctx, input.companyId);
    const contactId =
      input.contactId === undefined ? (old?.contactId ?? null) : input.contactId;
    await checkContacts(ctx, [
      input.contactId ?? null,
      ...(input.contactRoles ?? []).map((role) => role.contactId),
    ]);
    await lockPipeline(ctx);
    const { pipeline } = await currentPipeline(ctx.tx, ctx.organizationId);
    let stageKey: string;
    if (input.stageKey === undefined && input.stage === undefined) {
      stageKey = old!.stageKey;
    } else if (input.stageKey !== undefined && input.stage === undefined) {
      stageKey = input.stageKey;
    } else if (input.stageKey === undefined && input.stage !== undefined) {
      stageKey = old && old.stage === input.stage ? old.stageKey : input.stage;
    } else if (
      !(
        old &&
        input.stageKey === old.stageKey &&
        familyOf(old.stageKey) !== input.stage
      )
    ) {
      stageKey = input.stageKey!;
      if (familyOf(stageKey) !== input.stage)
        throw new ActionError(
          "INVALID_INPUT",
          `Send stage "${familyOf(stageKey)}" with stage key ${stageKey}`,
        );
    } else {
      stageKey = old && old.stage === input.stage ? old.stageKey : input.stage!;
    }
    if (
      !pipeline.stages.some((stage) => stage.key === stageKey) &&
      stageKey !== old?.stageKey
    )
      throw new ActionError(
        "INVALID_INPUT",
        `Stage ${stageKey} is not in the current pipeline`,
      );
    const ownerId = input.ownerId === undefined ? (old?.ownerId ?? null) : input.ownerId;
    if (
      ownerId &&
      ownerId !== old?.ownerId &&
      !(await isWorkspaceMember(ctx.tx, ctx.organizationId, ownerId))
    )
      throw new ActionError("INVALID_INPUT", "Choose a current workspace member as owner");
    const stage = familyOf(stageKey);
    let lostReason =
      input.lostReason === undefined ? (old?.lostReason ?? null) : input.lostReason || null;
    if (stage === "lost" && old?.stage !== "lost" && !lostReason)
      throw new ActionError("INVALID_INPUT", "Give a reason the deal was lost");
    if (stage !== "lost" && input.lostReason === undefined) lostReason = null;
    const roles = input.contactRoles;
    if (roles && new Set(roles.map((r) => r.contactId)).size !== roles.length)
      throw new ActionError("INVALID_INPUT", "Give each contact one role on a deal");
    const shouldSyncCustom = input.customAttributes !== undefined || !old;
    const customResult = shouldSyncCustom
      ? await validateAndMergeCustomAttributes(
          ctx.tx,
          ctx.organizationId,
          "object",
          SYSTEM_OBJECT_IDS.deal,
          old?.customAttributes ?? {},
          input.customAttributes,
          { enforceRequired: !old },
        )
      : null;
    return {
      values: {
        name: input.name ?? old!.name,
        companyId,
        contactId,
        valueMinor: input.valueMinor ?? old!.valueMinor,
        currency: input.currency ?? old!.currency,
        attributes: input.attributes ?? old!.attributes,
        customAttributes: customResult
          ? customResult.merged
          : (old?.customAttributes ?? {}),
        stage,
        stageKey,
        ownerId,
        lostReason,
        expectedCloseDate:
          input.expectedCloseDate === undefined
            ? (old?.expectedCloseDate ?? null)
            : input.expectedCloseDate,
        probability:
          input.probability === undefined ? (old?.probability ?? null) : input.probability,
        source:
          input.source === undefined ? (old?.source ?? null) : input.source || null,
      },
      roles,
      customResult,
    };
  }
  async function saveRoles(
    ctx: ActionContext,
    dealId: string,
    roles: z.infer<typeof DealPatchFields>["contactRoles"],
  ) {
    if (!roles) return;
    await ctx.tx
      .delete(dealContacts)
      .where(and(eq(dealContacts.organizationId, ctx.organizationId), eq(dealContacts.dealId, dealId)));
    if (roles.length)
      await ctx.tx.insert(dealContacts).values(
        roles.map((role, position) => ({
          organizationId: ctx.organizationId,
          dealId,
          contactId: role.contactId,
          role: role.role,
          position,
        })),
      );
  }
  registry.register("crm", {
    name: "crm.deal.create",
    description:
      "Create a deal; money is represented in integer minor units. Send stageKey for a configured stage with stage set to its family; entering won publishes a handoff event.",
    permission: "deal:write",
    mutation: true,
    riskTier: "internal_write",
    governanceCategories: ["money_movement"],
    agentInvocable: true,
    input: DealFields,
    output: DealRecord,
    touches: dealTouches,
    approvalPolicyFacts: async (input) => ({
      amountMinor: input.valueMinor,
      currency: input.currency,
    }),
    validate: (input) => attributes.validate("deal", input.attributes),
    handler: async (input, ctx) => {
      const { values, roles, customResult } = await dealValues(ctx, input, null);
      const id = randomUUID();
      await ctx.tx
        .insert(deals)
        .values({ ...values, organizationId: ctx.organizationId, id });
      await saveRoles(ctx, id, roles);
      if (customResult) {
        await syncAttributeValues(
          ctx.tx,
          ctx.organizationId,
          "deal",
          id,
          customResult.allDefs,
          customResult.merged,
        );
      }
      const result = (await loadDeal(ctx.tx, ctx.organizationId, id))!;
      await dealEvents(ctx, result);
      return result;
    },
  });
  registry.register("crm", {
    name: "crm.deal.update",
    description:
      "Replace a deal using an expected version; omitted owner, close date, probability, source, lost reason and roles keep their values. Entering won publishes a handoff event; entering lost requires a reason.",
    permission: "deal:write",
    mutation: true,
    riskTier: "internal_write",
    governanceCategories: ["money_movement"],
    agentInvocable: true,
    input: UpdateDeal,
    output: DealRecord,
    touches: dealTouches,
    approvalPolicyFacts: async (input, ctx) => {
      if (input.valueMinor !== undefined && input.currency !== undefined) {
        return { amountMinor: input.valueMinor, currency: input.currency };
      }
      const existing = await loadDeal(ctx.tx, ctx.organizationId, input.id);
      if (!existing) {
        return input.valueMinor !== undefined
          ? { amountMinor: input.valueMinor }
          : {};
      }
      return {
        amountMinor: input.valueMinor ?? existing.valueMinor,
        currency: input.currency ?? existing.currency,
      };
    },
    validate: (input) => {
      if (input.attributes !== undefined)
        attributes.validate("deal", input.attributes);
    },
    handler: async ({ id, expectedVersion, ...input }, ctx) => {
      const old = await loadDeal(ctx.tx, ctx.organizationId, id, true);
      if (!old || old.version !== expectedVersion) stale();
      const { values, roles, customResult } = await dealValues(ctx, input, old);
      await ctx.tx
        .update(deals)
        .set({ ...values, version: expectedVersion + 1 })
        .where(and(eq(deals.organizationId, ctx.organizationId), eq(deals.id, id)));
      await saveRoles(ctx, id, roles);
      if (customResult) {
        await syncAttributeValues(
          ctx.tx,
          ctx.organizationId,
          "deal",
          id,
          customResult.allDefs,
          customResult.merged,
        );
      }
      const result = (await loadDeal(ctx.tx, ctx.organizationId, id))!;
      await dealEvents(ctx, result, old.stage);
      return result;
    },
  });
  registry.register("crm", {
    name: "crm.deal.list",
    description:
      "List deals ordered by ID; pass the final ID as after to continue. A member's AI client uses crm.deal.search, which filters and names the company, contact and owner.",
    permission: "deal:read",
    mutation: false,
    riskTier: "read",
    // One way to find deals on the Personal AI surface (ADR 0076).
    personalAiCallable: false,
    input: ListRecords,
    output: z.array(DealRecord),
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(deals)
        .where(
          and(
            eq(deals.organizationId, ctx.organizationId),
            input.after ? gt(deals.id, input.after) : undefined,
          ),
        )
        .orderBy(deals.id)
        .limit(input.limit);
      return (await hydrateDeals(ctx.tx, ctx.organizationId, rows)).map((row) =>
        DealRecord.parse(row),
      );
    },
  });
}

function ignoredConfigurations() {
  // Direct callers without a registry still read and publish revisions; only
  // upgrade planning needs the definition.
  return new ConfigurationRegistry();
}

export { migrateCrm } from "./migrate.ts";

import { prompts } from "./ask-ai.ts";
import { DealWon, manifest } from "./index.ts";
import { migrateCrm } from "./migrate.ts";
export function createCrmServerPlugin(config: CrmConfig = {}): ServerPlugin {
  return {
    manifest,
    install: (context) => {
      for (const prompt of prompts) context.prompts?.register("crm", prompt);
      registerCrmActions(context.actions, context.attributes, context.bus, {
        ...context,
        googlePlacesApiKey: config.googlePlacesApiKey,
      });
    },
    migrate: migrateCrm,
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
  };
}

export const serverPlugin: ServerPlugin = createCrmServerPlugin();
