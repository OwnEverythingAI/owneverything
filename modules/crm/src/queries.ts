import { and, asc, eq, gt, gte, ilike, isNull, lte, notInArray, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  CompanyRecord,
  ContactRecord,
  DealRecord,
  CompanySearchPage,
  ContactSearchPage,
  DealForecast,
  DealForecastInput,
  DealListFilters,
  DealSearchPage,
  DealStageSummary,
  SearchCompanies,
  SearchContacts,
  SearchDeals,
} from "@owneverything/contracts";
import {
  ActionError,
  companies,
  contacts,
  workspaceMemberNames,
  type ActionContext,
  type ActionRegistry,
} from "@owneverything/core";
import { dealSearchForAgents } from "./agent-view.ts";
import { companyProfiles, contactProfiles, deals } from "./schema.ts";
import {
  buildFilterCondition,
  buildSortOrder,
  loadAttributeDefinitions,
  type FilterSortContext,
} from "./custom-attributes.ts";
import {
  companyColumns,
  companyProfileJoin,
  contactColumns,
  contactProfileJoin,
  dealColumns,
  hydrateDeals,
  loadCompany,
  loadContact,
  loadDeal,
  SYSTEM_OBJECT_IDS,
  toCompany,
  toContact,
} from "./records.ts";
import { currentPipeline } from "./pipeline.ts";
import { literal, notFound, requireCrmReader } from "./shared.ts";

const id = z.strictObject({ id: z.uuid() });
type Filters = {
  [K in keyof z.infer<typeof DealListFilters>]?: z.infer<typeof DealListFilters>[K] | undefined;
} & { stage?: string | undefined };

/** Server-side deal filters shared by search, board totals and forecast. */
function dealConditions(ctx: ActionContext, input: Filters): SQL[] {
  if ((input.minValueMinor !== undefined || input.maxValueMinor !== undefined) && !input.currency)
    throw new ActionError(
      "INVALID_INPUT",
      "Choose a currency for a value range; currencies are never compared",
    );
  if (input.closeFrom && input.closeThrough && input.closeFrom > input.closeThrough)
    throw new ActionError("INVALID_INPUT", "The close date range is reversed");
  const owner =
    input.ownership === "mine"
      ? ctx.actor.kind === "user"
        ? eq(deals.ownerId, ctx.actor.id)
        : sql`false`
      : input.ownership === "unassigned"
        ? isNull(deals.ownerId)
        : undefined;
  return [
    eq(deals.organizationId, ctx.organizationId),
    input.companyId ? eq(deals.companyId, input.companyId) : undefined,
    input.stage ? eq(deals.stage, input.stage) : undefined,
    input.stageKey ? eq(deals.stageKey, input.stageKey) : undefined,
    owner,
    input.ownerId ? eq(deals.ownerId, input.ownerId) : undefined,
    input.closeFrom ? gte(deals.expectedCloseDate, input.closeFrom) : undefined,
    input.closeThrough ? lte(deals.expectedCloseDate, input.closeThrough) : undefined,
    input.currency ? eq(deals.currency, input.currency) : undefined,
    input.minValueMinor !== undefined ? gte(deals.valueMinor, input.minValueMinor) : undefined,
    input.maxValueMinor !== undefined ? lte(deals.valueMinor, input.maxValueMinor) : undefined,
  ].filter((condition): condition is SQL => !!condition);
}

/** Effective probability: won 100, lost 0, else the override or the stage probability. */
async function probabilitySql(ctx: ActionContext) {
  const { pipeline, configuration } = await currentPipeline(ctx.tx, ctx.organizationId);
  const stageCase = sql.join(
    pipeline.stages.map((stage) => sql`when ${stage.key} then ${stage.probability}::int`),
    sql` `,
  );
  return {
    configuration,
    probability: sql`(case when ${deals.stage} = 'won' then 100 when ${deals.stage} = 'lost' then 0 else coalesce(${deals.probability}, case ${deals.stageKey} ${stageCase} else 0 end) end)`,
  };
}
const totals = (probability: SQL) => ({
  currency: deals.currency,
  count: sql<number>`count(*)::int`,
  valueMinor: sql<string>`coalesce(sum(${deals.valueMinor}), 0)::text`,
  weightedMinor: sql<string>`coalesce(round(sum(${deals.valueMinor}::numeric * ${probability}) / 100), 0)::text`,
});

export function registerCrmQueries(actions: ActionRegistry) {
  const authorized = requireCrmReader;
  actions.register("crm", {
    name: "crm.company.get",
    description:
      "Read a company by ID in the current organization. Human callers require live membership; managed agents cannot use broad CRM reads.",
    permission: "customer:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: id,
    output: CompanyRecord,
    authorize: authorized,
    handler: async (input, ctx) =>
      (await loadCompany(ctx.tx, ctx.organizationId, input.id)) ?? notFound(),
  });
  actions.register("crm", {
    name: "crm.contact.get",
    description:
      "Read a contact by ID in the current organization; a merged contact names its surviving contact. Human callers require live membership; managed agents cannot use broad CRM reads.",
    permission: "person:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: id,
    output: ContactRecord,
    authorize: authorized,
    handler: async (input, ctx) =>
      (await loadContact(ctx.tx, ctx.organizationId, input.id)) ?? notFound(),
  });
  actions.register("crm", {
    name: "crm.deal.get",
    description:
      "Read a deal by ID in the current organization. Human callers require live membership; managed agents cannot use broad CRM reads.",
    permission: "deal:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: id,
    output: DealRecord,
    authorize: authorized,
    handler: async (input, ctx) =>
      (await loadDeal(ctx.tx, ctx.organizationId, input.id)) ?? notFound(),
  });
  actions.register("crm", {
    name: "crm.company.search",
    description:
      "Search company names and domains on the server with literal matching, custom attribute filters, sorting, and ID/offset pagination. Human callers require current membership.",
    permission: "customer:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: SearchCompanies,
    output: CompanySearchPage,
    authorize: authorized,
    handler: async (input, ctx) => {
      const query = literal(input.query);
      const defs =
        input.filter || input.sort
          ? await loadAttributeDefinitions(
              ctx.tx,
              ctx.organizationId,
              "object",
              SYSTEM_OBJECT_IDS.company,
              true,
            )
          : [];
      const fsCtx: FilterSortContext = {
        organizationId: ctx.organizationId,
        targetKind: "company",
        targetIdColumn: companies.id,
        builtinFields: {
          id: { column: companies.id, kind: "uuid" },
          name: { column: companies.name, kind: "text" },
          domain: { column: companyProfiles.domain, kind: "text" },
          industry: { column: companyProfiles.industry, kind: "text" },
          sizeBand: { column: companyProfiles.sizeBand, kind: "text" },
          description: { column: companyProfiles.description, kind: "text" },
          enrichedAt: { column: companyProfiles.enrichedAt, kind: "date" },
        },
        attributeDefs: defs,
      };
      const filterSql = buildFilterCondition(fsCtx, input.filter);
      const useOffset = Boolean(input.sort) || (input.offset !== undefined && !input.after);
      const offset = useOffset ? (input.offset ?? 0) : 0;
      const orderBy = buildSortOrder(fsCtx, input.sort, [asc(companies.id)]);
      const rows = await ctx.tx
        .select(companyColumns)
        .from(companies)
        .leftJoin(companyProfiles, companyProfileJoin)
        .where(
          and(
            eq(companies.organizationId, ctx.organizationId),
            !useOffset && input.after ? gt(companies.id, input.after) : undefined,
            input.query
              ? or(ilike(companies.name, query), ilike(companyProfiles.domain, query))
              : undefined,
            filterSql,
          ),
        )
        .orderBy(...orderBy)
        .limit(input.limit + 1)
        .offset(offset);
      const hasMore = rows.length > input.limit;
      return CompanySearchPage.parse({
        rows: rows.slice(0, input.limit).map(toCompany),
        nextCursor: !input.sort && hasMore ? rows[input.limit - 1]!.id : null,
        nextOffset: hasMore ? offset + input.limit : null,
      });
    },
  });
  actions.register("crm", {
    name: "crm.contact.search",
    description:
      "Search unmerged contact names/email, optionally within one company. Company names are searchable and returned only with customer:read. Supports custom attribute filters, sorting, and ID/offset pagination.",
    permission: "person:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: SearchContacts,
    output: ContactSearchPage,
    authorize: authorized,
    handler: async (input, ctx) => {
      const canReadCompany = ctx.permissions.includes("customer:read");
      const query = literal(input.query);
      const defs =
        input.filter || input.sort
          ? await loadAttributeDefinitions(
              ctx.tx,
              ctx.organizationId,
              "object",
              SYSTEM_OBJECT_IDS.contact,
              true,
            )
          : [];
      const fsCtx: FilterSortContext = {
        organizationId: ctx.organizationId,
        targetKind: "contact",
        targetIdColumn: contacts.id,
        builtinFields: {
          id: { column: contacts.id, kind: "uuid" },
          displayName: { column: contacts.displayName, kind: "text" },
          email: { column: contacts.email, kind: "text" },
          title: { column: contactProfiles.title, kind: "text" },
          companyId: { column: contacts.companyId, kind: "uuid" },
          companyName: {
            column: companies.name,
            kind: "text",
            allowed: canReadCompany,
          },
          enrichedAt: { column: contactProfiles.enrichedAt, kind: "date" },
        },
        attributeDefs: defs,
      };
      const filterSql = buildFilterCondition(fsCtx, input.filter);
      const useOffset = Boolean(input.sort) || (input.offset !== undefined && !input.after);
      const offset = useOffset ? (input.offset ?? 0) : 0;
      const orderBy = buildSortOrder(fsCtx, input.sort, [asc(contacts.id)]);
      const rows = await ctx.tx
        .select({
          ...contactColumns,
          companyName: canReadCompany ? companies.name : sql<string | null>`null`,
        })
        .from(contacts)
        .leftJoin(contactProfiles, contactProfileJoin)
        .leftJoin(
          companies,
          and(
            eq(companies.organizationId, contacts.organizationId),
            eq(companies.id, contacts.companyId),
          ),
        )
        .where(
          and(
            eq(contacts.organizationId, ctx.organizationId),
            isNull(contactProfiles.mergedIntoId),
            !useOffset && input.after ? gt(contacts.id, input.after) : undefined,
            input.companyId ? eq(contacts.companyId, input.companyId) : undefined,
            input.query
              ? or(
                  ilike(contacts.displayName, query),
                  ilike(contacts.email, query),
                  canReadCompany ? ilike(companies.name, query) : undefined,
                )
              : undefined,
            filterSql,
          ),
        )
        .orderBy(...orderBy)
        .limit(input.limit + 1)
        .offset(offset);
      const hasMore = rows.length > input.limit;
      return ContactSearchPage.parse({
        rows: rows
          .slice(0, input.limit)
          .map((row) => ({ ...toContact(row), companyName: row.companyName })),
        nextCursor: !input.sort && hasMore ? rows[input.limit - 1]!.id : null,
        nextOffset: hasMore ? offset + input.limit : null,
      });
    },
  });
  actions.register("crm", {
    name: "crm.deal.search",
    description:
      "Search deal names with server-side stage, owner, company, close-date, value, and custom attribute filters, sorting, and ID/offset pagination. Related company/contact names participate only when their read permissions are granted. A null nextCursor and nextOffset mean there are no more.",
    permission: "deal:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    agent: dealSearchForAgents,
    input: SearchDeals,
    output: DealSearchPage,
    authorize: authorized,
    handler: async (input, ctx) => {
      const customer = ctx.permissions.includes("customer:read"),
        person = ctx.permissions.includes("person:read");
      const query = literal(input.query);
      const defs =
        input.filter || input.sort
          ? await loadAttributeDefinitions(
              ctx.tx,
              ctx.organizationId,
              "object",
              SYSTEM_OBJECT_IDS.deal,
              true,
            )
          : [];
      const fsCtx: FilterSortContext = {
        organizationId: ctx.organizationId,
        targetKind: "deal",
        targetIdColumn: deals.id,
        builtinFields: {
          id: { column: deals.id, kind: "uuid" },
          name: { column: deals.name, kind: "text" },
          valueMinor: { column: deals.valueMinor, kind: "number" },
          currency: { column: deals.currency, kind: "text" },
          stage: { column: deals.stage, kind: "text" },
          stageKey: { column: deals.stageKey, kind: "text" },
          ownerId: { column: deals.ownerId, kind: "text" },
          companyId: { column: deals.companyId, kind: "uuid" },
          expectedCloseDate: { column: deals.expectedCloseDate, kind: "date" },
          probability: { column: deals.probability, kind: "number" },
          source: { column: deals.source, kind: "text" },
          companyName: { column: companies.name, kind: "text", allowed: customer },
          contactName: {
            column: contacts.displayName,
            kind: "text",
            allowed: person,
          },
        },
        attributeDefs: defs,
      };
      const filterSql = buildFilterCondition(fsCtx, input.filter);
      const useOffset = Boolean(input.sort) || (input.offset !== undefined && !input.after);
      const offset = useOffset ? (input.offset ?? 0) : 0;
      const orderBy = buildSortOrder(fsCtx, input.sort, [asc(deals.id)]);
      const rows = await ctx.tx
        .select({
          ...dealColumns,
          companyName: customer ? companies.name : sql<string | null>`null`,
          contactName: person ? contacts.displayName : sql<string | null>`null`,
        })
        .from(deals)
        .leftJoin(
          companies,
          and(
            eq(companies.organizationId, deals.organizationId),
            eq(companies.id, deals.companyId),
          ),
        )
        .leftJoin(
          contacts,
          and(
            eq(contacts.organizationId, deals.organizationId),
            eq(contacts.id, deals.contactId),
          ),
        )
        .where(
          and(
            ...dealConditions(ctx, input),
            !useOffset && input.after ? gt(deals.id, input.after) : undefined,
            input.query
              ? or(
                  ilike(deals.name, query),
                  customer ? ilike(companies.name, query) : undefined,
                  person ? ilike(contacts.displayName, query) : undefined,
                )
              : undefined,
            filterSql,
          ),
        )
        .orderBy(...orderBy)
        .limit(input.limit + 1)
        .offset(offset);
      const hasMore = rows.length > input.limit;
      const page = rows.slice(0, input.limit);
      const owners = new Map(
        (
          await workspaceMemberNames(
            ctx.tx,
            ctx.organizationId,
            [...new Set(page.map((row) => row.ownerId).filter((v): v is string => !!v))],
          )
        ).map((member) => [member.id, member.name]),
      );
      return DealSearchPage.parse({
        rows: (await hydrateDeals(ctx.tx, ctx.organizationId, page)).map((row) => ({
          ...row,
          ownerName: row.ownerId ? (owners.get(row.ownerId) ?? null) : null,
        })),
        nextCursor: !input.sort && hasMore ? rows[input.limit - 1]!.id : null,
        nextOffset: hasMore ? offset + input.limit : null,
      });
    },
  });
  actions.register("crm", {
    name: "crm.deal.summary",
    description:
      "Count and total the deals matching the list filters, per stage and per currency, with weighted value. Totals are decimal strings of minor units; currencies are never combined.",
    permission: "deal:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: DealListFilters.omit({ stageKey: true }),
    output: DealStageSummary,
    authorize: authorized,
    handler: async (input, ctx) => {
      const { probability } = await probabilitySql(ctx);
      const customer = ctx.permissions.includes("customer:read");
      const person = ctx.permissions.includes("person:read");
      const query = literal(input.query);
      const rows = await ctx.tx
        .select({ stageKey: deals.stageKey, ...totals(probability) })
        .from(deals)
        .leftJoin(
          companies,
          and(eq(companies.organizationId, deals.organizationId), eq(companies.id, deals.companyId)),
        )
        .leftJoin(
          contacts,
          and(eq(contacts.organizationId, deals.organizationId), eq(contacts.id, deals.contactId)),
        )
        .where(
          and(
            ...dealConditions(ctx, input),
            input.query
              ? or(
                  ilike(deals.name, query),
                  customer ? ilike(companies.name, query) : undefined,
                  person ? ilike(contacts.displayName, query) : undefined,
                )
              : undefined,
          ),
        )
        .groupBy(deals.stageKey, deals.currency)
        .orderBy(deals.stageKey, deals.currency);
      return { totals: rows };
    },
  });
  actions.register("crm", {
    name: "crm.deal.forecast",
    description:
      "A configured estimate, not a commitment: open deals expected to close in a month window (plus earlier and undated), summed per owner and per period and currency as value and value × probability.",
    permission: "deal:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: DealForecastInput,
    output: DealForecast,
    authorize: authorized,
    handler: async (input, ctx) => {
      const { probability, configuration } = await probabilitySql(ctx);
      const [year, month] = input.fromMonth.split("-").map(Number) as [number, number];
      const start = `${input.fromMonth}-01`;
      const endMonth = new Date(Date.UTC(year, month - 1 + input.months, 1));
      const end = endMonth.toISOString().slice(0, 10);
      const where = and(
        eq(deals.organizationId, ctx.organizationId),
        notInArray(deals.stage, ["won", "lost"]),
        input.ownerId ? eq(deals.ownerId, input.ownerId) : undefined,
        or(isNull(deals.expectedCloseDate), sql`${deals.expectedCloseDate} < ${end}`),
      );
      const period = sql<string>`(case when ${deals.expectedCloseDate} is null then 'undated' when ${deals.expectedCloseDate} < ${start} then 'earlier' else to_char(${deals.expectedCloseDate}, 'YYYY-MM') end)`;
      const byOwner = await ctx.tx
        .select({ ownerId: deals.ownerId, ...totals(probability) })
        .from(deals)
        .where(where)
        .groupBy(deals.ownerId, deals.currency)
        .orderBy(deals.ownerId, deals.currency);
      const byPeriod = await ctx.tx
        .select({ period, ...totals(probability) })
        .from(deals)
        .where(where)
        // Positional: the period expression carries parameters.
        .groupBy(sql`1`, sql`2`)
        .orderBy(sql`1`, sql`2`);
      const names = new Map(
        (
          await workspaceMemberNames(
            ctx.tx,
            ctx.organizationId,
            byOwner.map((row) => row.ownerId).filter((v): v is string => !!v),
          )
        ).map((m) => [m.id, m.name]),
      );
      return {
        basis: "configured-probability" as const,
        configuration,
        byOwner: byOwner.map((row) => ({
          ...row,
          ownerName: row.ownerId ? (names.get(row.ownerId) ?? null) : null,
        })),
        byPeriod,
      };
    },
  });
}
