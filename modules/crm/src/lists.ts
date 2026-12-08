import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import {
  CrmList,
  CrmListCreate,
  CrmListDelete,
  CrmListEntry,
  CrmListEntryAdd,
  CrmListEntryChangedPayload,
  CrmListEntryList,
  CrmListEntryPage,
  CrmListEntryRemove,
  CrmListEntryUpdate,
  CrmListGet,
  CrmListList,
  CrmListUpdate,
  CrmListView,
  CrmListViewCreate,
  CrmListViewDelete,
  CrmListViewList,
  CrmListViewUpdate,
  CrmSlug,
} from "@owneverything/contracts";
import {
  ActionError,
  companies,
  contacts,
  requireWorkspaceMember,
  touchRecord,
  type ActionContext,
  type DbExecutor,
  type ServerPlugin,
} from "@owneverything/core";
import {
  companyProfiles,
  contactProfiles,
  crmAttributeDefinitions,
  crmAttributeValues,
  crmCustomRecords,
  crmListEntries,
  crmLists,
  crmListViews,
  crmObjects,
  deals,
} from "./schema.ts";
import {
  buildFilterCondition,
  buildSortOrder,
  loadAttributeDefinitions,
  syncAttributeValues,
  validateAndMergeCustomAttributes,
  type CrmTargetKindType,
  type FilterSortContext,
} from "./custom-attributes.ts";
import {
  iso,
  requireCrmReader,
  requireTargetPermission,
  slugify,
  stale,
} from "./shared.ts";

type ListRow = typeof crmLists.$inferSelect;
type EntryRow = typeof crmListEntries.$inferSelect;
type ViewRow = typeof crmListViews.$inferSelect;

export const DEFAULT_LIST_STAGES = [
  { id: "lead", label: "Lead", color: "gray", position: 0 },
  { id: "in_review", label: "In Review", color: "blue", position: 1 },
  { id: "qualified", label: "Qualified", color: "amber", position: 2 },
  { id: "done", label: "Done", color: "green", position: 3 },
] as const;

function toList(row: ListRow) {
  return CrmList.parse({
    id: row.id,
    name: row.name,
    slug: row.slug,
    targetKind: row.targetKind,
    targetObjectId: row.targetObjectId,
    description: row.description,
    archivedAt: row.archivedAt ? iso(row.archivedAt) : null,
    version: row.version,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  });
}

function toListView(row: ViewRow) {
  return CrmListView.parse({
    id: row.id,
    listId: row.listId,
    name: row.name,
    scope: row.scope,
    ownerId: row.ownerId,
    layout: row.layout,
    config: row.config,
    version: row.version,
  });
}

async function resolveTargetSummaries(
  tx: DbExecutor,
  organizationId: string,
  targetKind: CrmTargetKindType,
  targetIds: readonly string[],
): Promise<Map<string, { title: string; subtitle: string | null }>> {
  const result = new Map<string, { title: string; subtitle: string | null }>();
  const uniqueIds = [...new Set(targetIds)];
  if (!uniqueIds.length) return result;

  if (targetKind === "company") {
    const rows = await tx
      .select({
        id: companies.id,
        name: companies.name,
        domain: companyProfiles.domain,
      })
      .from(companies)
      .leftJoin(
        companyProfiles,
        and(
          eq(companyProfiles.organizationId, companies.organizationId),
          eq(companyProfiles.companyId, companies.id),
        ),
      )
      .where(
        and(
          eq(companies.organizationId, organizationId),
          inArray(companies.id, uniqueIds),
        ),
      );
    for (const r of rows)
      result.set(r.id, { title: r.name, subtitle: r.domain ?? null });
  } else if (targetKind === "contact") {
    const rows = await tx
      .select({
        id: contacts.id,
        displayName: contacts.displayName,
        email: contacts.email,
        title: contactProfiles.title,
      })
      .from(contacts)
      .leftJoin(
        contactProfiles,
        and(
          eq(contactProfiles.organizationId, contacts.organizationId),
          eq(contactProfiles.contactId, contacts.id),
        ),
      )
      .where(
        and(
          eq(contacts.organizationId, organizationId),
          inArray(contacts.id, uniqueIds),
        ),
      );
    for (const r of rows)
      result.set(r.id, {
        title: r.displayName,
        subtitle: r.email ?? r.title ?? null,
      });
  } else if (targetKind === "deal") {
    const rows = await tx
      .select({
        id: deals.id,
        name: deals.name,
        stageKey: deals.stageKey,
        currency: deals.currency,
        valueMinor: deals.valueMinor,
      })
      .from(deals)
      .where(
        and(
          eq(deals.organizationId, organizationId),
          inArray(deals.id, uniqueIds),
        ),
      );
    for (const r of rows)
      result.set(r.id, {
        title: r.name,
        subtitle: `${r.stageKey} · ${r.currency} ${(r.valueMinor / 100).toFixed(2)}`,
      });
  } else {
    const rows = await tx
      .select({
        id: crmCustomRecords.id,
        title: crmCustomRecords.title,
      })
      .from(crmCustomRecords)
      .where(
        and(
          eq(crmCustomRecords.organizationId, organizationId),
          inArray(crmCustomRecords.id, uniqueIds),
        ),
      );
    for (const r of rows) result.set(r.id, { title: r.title, subtitle: null });
  }

  return result;
}

async function verifyTargetInTenant(
  tx: DbExecutor,
  organizationId: string,
  list: ListRow,
  targetKind: CrmTargetKindType,
  targetId: string,
) {
  if (list.targetKind !== targetKind)
    throw new ActionError(
      "INVALID_INPUT",
      `List "${list.name}" accepts ${list.targetKind} records, not ${targetKind}`,
    );
  if (targetKind === "company") {
    const [row] = await tx
      .select({ id: companies.id })
      .from(companies)
      .where(
        and(eq(companies.organizationId, organizationId), eq(companies.id, targetId)),
      );
    if (!row) throw new ActionError("NOT_FOUND", "Target company is unavailable");
  } else if (targetKind === "contact") {
    const [row] = await tx
      .select({ id: contacts.id })
      .from(contacts)
      .where(
        and(eq(contacts.organizationId, organizationId), eq(contacts.id, targetId)),
      );
    if (!row) throw new ActionError("NOT_FOUND", "Target contact is unavailable");
  } else if (targetKind === "deal") {
    const [row] = await tx
      .select({ id: deals.id })
      .from(deals)
      .where(and(eq(deals.organizationId, organizationId), eq(deals.id, targetId)));
    if (!row) throw new ActionError("NOT_FOUND", "Target deal is unavailable");
  } else {
    const [row] = await tx
      .select({ id: crmCustomRecords.id, objectId: crmCustomRecords.objectId })
      .from(crmCustomRecords)
      .where(
        and(
          eq(crmCustomRecords.organizationId, organizationId),
          eq(crmCustomRecords.id, targetId),
        ),
      );
    if (!row) throw new ActionError("NOT_FOUND", "Target custom record is unavailable");
    if (list.targetObjectId && row.objectId !== list.targetObjectId) {
      throw new ActionError(
        "INVALID_INPUT",
        "Custom record does not belong to this list's object",
      );
    }
  }
}

export function installLists({
  actions,
  bus,
}: Parameters<ServerPlugin["install"]>[0]) {
  async function publishListEntryChanged(
    ctx: ActionContext,
    payload: z.infer<typeof CrmListEntryChangedPayload>,
  ) {
    await bus.publish(
      {
        id: randomUUID(),
        type: "crm.listEntry.changed",
        organizationId: ctx.organizationId,
        actor: ctx.actor,
        aggregateId: payload.entryId,
        occurredAt: new Date().toISOString(),
        payload: CrmListEntryChangedPayload.parse(payload),
      },
      { tx: ctx.tx },
    );
  }

  async function hydrateEntries(
    tx: DbExecutor,
    organizationId: string,
    list: ListRow,
    rows: EntryRow[],
  ) {
    const summaries = await resolveTargetSummaries(
      tx,
      organizationId,
      list.targetKind as CrmTargetKindType,
      rows.map((r) => r.targetId),
    );
    return rows.map((r) => {
      const summary = summaries.get(r.targetId);
      return CrmListEntry.parse({
        id: r.id,
        listId: r.listId,
        targetKind: r.targetKind,
        targetId: r.targetId,
        targetTitle: summary?.title ?? "Deleted record",
        targetSubtitle: summary?.subtitle ?? null,
        stageOptionId: r.stageOptionId,
        attributes: r.attributes,
        position: r.position,
        createdBy: r.createdBy,
        version: r.version,
        createdAt: iso(r.createdAt),
        updatedAt: iso(r.updatedAt),
      });
    });
  }

  actions.register("crm", {
    name: "crm.list.list",
    description: "List CRM lists in the workspace.",
    permission: "customer:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: CrmListList,
    output: z.array(CrmList),
    authorize: requireCrmReader,
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(crmLists)
        .where(
          and(
            eq(crmLists.organizationId, ctx.organizationId),
            input.includeArchived ? undefined : isNull(crmLists.archivedAt),
          ),
        )
        .orderBy(crmLists.createdAt, crmLists.name);
      return rows.map(toList);
    },
  });

  actions.register("crm", {
    name: "crm.list.get",
    description: "Read a single CRM list by ID.",
    permission: "customer:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: CrmListGet,
    output: CrmList,
    authorize: requireCrmReader,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(crmLists)
        .where(
          and(
            eq(crmLists.organizationId, ctx.organizationId),
            eq(crmLists.id, input.id),
          ),
        );
      if (!row) throw new ActionError("NOT_FOUND", "CRM list is unavailable");
      return toList(row);
    },
  });

  actions.register("crm", {
    name: "crm.list.create",
    description:
      "Create an Attio-style CRM list for companies, contacts, deals, or a custom object, seeding a default stage select attribute.",
    permission: "customer:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    input: CrmListCreate,
    output: CrmList,
    handler: async (input, ctx) => {
      if (input.targetKind === "custom_record") {
        if (!input.targetObjectId)
          throw new ActionError(
            "INVALID_INPUT",
            "targetObjectId is required for custom_record lists",
          );
        const [obj] = await ctx.tx
          .select({ id: crmObjects.id })
          .from(crmObjects)
          .where(
            and(
              eq(crmObjects.organizationId, ctx.organizationId),
              eq(crmObjects.id, input.targetObjectId),
            ),
          );
        if (!obj)
          throw new ActionError("NOT_FOUND", "Target custom object is unavailable");
      }

      const baseSlug = input.slug ?? slugify(input.name);
      let slug = baseSlug;
      if (input.slug) {
        const [dup] = await ctx.tx
          .select({ id: crmLists.id })
          .from(crmLists)
          .where(
            and(
              eq(crmLists.organizationId, ctx.organizationId),
              eq(crmLists.slug, slug),
            ),
          );
        if (dup)
          throw new ActionError("CONFLICT", `List slug "${slug}" already exists`);
      } else {
        for (let suffix = 2; suffix < 100; suffix++) {
          const [dup] = await ctx.tx
            .select({ id: crmLists.id })
            .from(crmLists)
            .where(
              and(
                eq(crmLists.organizationId, ctx.organizationId),
                eq(crmLists.slug, slug),
              ),
            );
          if (!dup) break;
          slug = `${baseSlug.slice(0, 42)}_${suffix}`;
        }
      }
      CrmSlug.parse(slug);
      const now = new Date();
      const listId = randomUUID();
      const [row] = await ctx.tx
        .insert(crmLists)
        .values({
          organizationId: ctx.organizationId,
          id: listId,
          name: input.name,
          slug,
          targetKind: input.targetKind,
          targetObjectId: input.targetObjectId ?? null,
          description: input.description ?? null,
          archivedAt: null,
          version: 1,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      await ctx.tx.insert(crmAttributeDefinitions).values({
        organizationId: ctx.organizationId,
        id: randomUUID(),
        scopeKind: "list",
        scopeId: listId,
        key: "stage",
        label: "Stage",
        type: "select",
        config: { options: [...DEFAULT_LIST_STAGES] },
        required: false,
        position: 0,
        archivedAt: null,
        version: 1,
        createdAt: now,
        updatedAt: now,
      });

      return toList(row!);
    },
  });

  actions.register("crm", {
    name: "crm.list.update",
    description: "Update a CRM list's name or description.",
    permission: "customer:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    input: CrmListUpdate,
    output: CrmList,
    handler: async ({ id, expectedVersion, ...input }, ctx) => {
      const [existing] = await ctx.tx
        .select()
        .from(crmLists)
        .where(
          and(eq(crmLists.organizationId, ctx.organizationId), eq(crmLists.id, id)),
        )
        .for("update");
      if (!existing || existing.version !== expectedVersion) stale();
      const [row] = await ctx.tx
        .update(crmLists)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined
            ? { description: input.description }
            : {}),
          version: expectedVersion + 1,
          updatedAt: new Date(),
        })
        .where(and(eq(crmLists.organizationId, ctx.organizationId), eq(crmLists.id, id)))
        .returning();
      return toList(row!);
    },
  });

  actions.register("crm", {
    name: "crm.list.delete",
    description:
      "Soft-archive a CRM list by default, or permanently delete it and its entries/list-local attributes when permanent: true.",
    permission: "customer:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    input: CrmListDelete,
    output: z.object({ id: z.uuid(), deleted: z.boolean() }),
    handler: async (input, ctx) => {
      const [existing] = await ctx.tx
        .select()
        .from(crmLists)
        .where(
          and(
            eq(crmLists.organizationId, ctx.organizationId),
            eq(crmLists.id, input.id),
          ),
        )
        .for("update");
      if (!existing || existing.version !== input.expectedVersion) stale();
      if (!input.permanent) {
        const now = new Date();
        await ctx.tx
          .update(crmLists)
          .set({
            archivedAt: now,
            version: input.expectedVersion + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(crmLists.organizationId, ctx.organizationId),
              eq(crmLists.id, input.id),
            ),
          );
        return { id: input.id, deleted: false };
      }

      const listAttrs = await ctx.tx
        .select({ id: crmAttributeDefinitions.id })
        .from(crmAttributeDefinitions)
        .where(
          and(
            eq(crmAttributeDefinitions.organizationId, ctx.organizationId),
            eq(crmAttributeDefinitions.scopeKind, "list"),
            eq(crmAttributeDefinitions.scopeId, input.id),
          ),
        );
      if (listAttrs.length) {
        await ctx.tx.delete(crmAttributeValues).where(
          and(
            eq(crmAttributeValues.organizationId, ctx.organizationId),
            inArray(
              crmAttributeValues.attributeId,
              listAttrs.map((a) => a.id),
            ),
          ),
        );
      }
      await ctx.tx
        .delete(crmListEntries)
        .where(
          and(
            eq(crmListEntries.organizationId, ctx.organizationId),
            eq(crmListEntries.listId, input.id),
          ),
        );
      await ctx.tx
        .delete(crmAttributeDefinitions)
        .where(
          and(
            eq(crmAttributeDefinitions.organizationId, ctx.organizationId),
            eq(crmAttributeDefinitions.scopeKind, "list"),
            eq(crmAttributeDefinitions.scopeId, input.id),
          ),
        );
      await ctx.tx
        .delete(crmLists)
        .where(
          and(
            eq(crmLists.organizationId, ctx.organizationId),
            eq(crmLists.id, input.id),
          ),
        );
      return { id: input.id, deleted: true };
    },
  });

  actions.register("crm", {
    name: "crm.listEntry.list",
    description:
      "List entries in a CRM list with target titles, server-side filtering, sorting, and pagination.",
    permission: "customer:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: CrmListEntryList,
    output: CrmListEntryPage,
    authorize: requireCrmReader,
    handler: async (input, ctx) => {
      const [list] = await ctx.tx
        .select()
        .from(crmLists)
        .where(
          and(
            eq(crmLists.organizationId, ctx.organizationId),
            eq(crmLists.id, input.listId),
          ),
        );
      if (!list) throw new ActionError("NOT_FOUND", "CRM list is unavailable");
      requireTargetPermission(ctx, list.targetKind as CrmTargetKindType, false);

      const defs = await loadAttributeDefinitions(
        ctx.tx,
        ctx.organizationId,
        "list",
        list.id,
        true,
      );
      const targetTitleSql =
        list.targetKind === "company"
          ? sql`coalesce(${companies.name}, '')`
          : list.targetKind === "contact"
            ? sql`coalesce(${contacts.displayName}, '')`
            : list.targetKind === "deal"
              ? sql`coalesce(${deals.name}, '')`
              : sql`coalesce(${crmCustomRecords.title}, '')`;

      const fsCtx: FilterSortContext = {
        organizationId: ctx.organizationId,
        targetKind: "list_entry",
        targetIdColumn: crmListEntries.id,
        builtinFields: {
          stageOptionId: { column: crmListEntries.stageOptionId, kind: "text" },
          position: { column: crmListEntries.position, kind: "number" },
          createdAt: { column: crmListEntries.createdAt, kind: "date" },
          updatedAt: { column: crmListEntries.updatedAt, kind: "date" },
          targetTitle: { column: targetTitleSql, kind: "text" },
          id: { column: crmListEntries.id, kind: "uuid" },
        },
        attributeDefs: defs,
      };
      const filterSql = buildFilterCondition(fsCtx, input.filter);
      const orderBy = buildSortOrder(fsCtx, input.sort, [
        asc(crmListEntries.position),
        asc(crmListEntries.id),
      ]);
      const limit = input.limit ?? 50;
      const offset = input.offset ?? 0;

      const baseQuery = ctx.tx
        .select({ entry: crmListEntries })
        .from(crmListEntries);
      const joinedQuery =
        list.targetKind === "company"
          ? baseQuery.leftJoin(
              companies,
              and(
                eq(companies.organizationId, crmListEntries.organizationId),
                eq(companies.id, crmListEntries.targetId),
              ),
            )
          : list.targetKind === "contact"
            ? baseQuery.leftJoin(
                contacts,
                and(
                  eq(contacts.organizationId, crmListEntries.organizationId),
                  eq(contacts.id, crmListEntries.targetId),
                ),
              )
            : list.targetKind === "deal"
              ? baseQuery.leftJoin(
                  deals,
                  and(
                    eq(deals.organizationId, crmListEntries.organizationId),
                    eq(deals.id, crmListEntries.targetId),
                  ),
                )
              : baseQuery.leftJoin(
                  crmCustomRecords,
                  and(
                    eq(
                      crmCustomRecords.organizationId,
                      crmListEntries.organizationId,
                    ),
                    eq(crmCustomRecords.id, crmListEntries.targetId),
                  ),
                );

      const rows = await joinedQuery
        .where(
          and(
            eq(crmListEntries.organizationId, ctx.organizationId),
            eq(crmListEntries.listId, list.id),
            filterSql,
          ),
        )
        .orderBy(...orderBy)
        .limit(limit + 1)
        .offset(offset);

      const pageRows = rows.slice(0, limit).map((r) => r.entry);
      return CrmListEntryPage.parse({
        rows: await hydrateEntries(ctx.tx, ctx.organizationId, list, pageRows),
        nextOffset: rows.length > limit ? offset + limit : null,
      });
    },
  });

  actions.register("crm", {
    name: "crm.listEntry.add",
    description:
      "Add an existing company, contact, deal, or custom record to a CRM list and emit crm.listEntry.changed.",
    permission: "customer:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    input: CrmListEntryAdd,
    output: CrmListEntry,
    touches: (_, entry) => [
      {
        module: "crm",
        type: entry.targetKind === "custom_record" ? "custom-record" : entry.targetKind,
        id: entry.targetId,
      },
      { module: "crm", type: "list", id: entry.listId },
    ],
    authorize: async (input, ctx) => {
      if (ctx.actor.kind === "agent")
        throw new ActionError("FORBIDDEN", "Managed agents cannot modify CRM lists");
      if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
      requireTargetPermission(ctx, input.targetKind, false);
    },
    handler: async (input, ctx) => {
      const [list] = await ctx.tx
        .select()
        .from(crmLists)
        .where(
          and(
            eq(crmLists.organizationId, ctx.organizationId),
            eq(crmLists.id, input.listId),
          ),
        );
      if (!list) throw new ActionError("NOT_FOUND", "CRM list is unavailable");
      if (list.archivedAt)
        throw new ActionError("CONFLICT", "Cannot add entries to an archived list");

      await verifyTargetInTenant(
        ctx.tx,
        ctx.organizationId,
        list,
        input.targetKind,
        input.targetId,
      );

      const [dup] = await ctx.tx
        .select({ id: crmListEntries.id })
        .from(crmListEntries)
        .where(
          and(
            eq(crmListEntries.organizationId, ctx.organizationId),
            eq(crmListEntries.listId, list.id),
            eq(crmListEntries.targetKind, input.targetKind),
            eq(crmListEntries.targetId, input.targetId),
          ),
        );
      if (dup)
        throw new ActionError("CONFLICT", "Record is already present in this list");

      const rawAttrs = { ...(input.attributes ?? {}) };
      let stageOptionId: string | null = input.stageOptionId ?? null;
      if (stageOptionId !== null) {
        rawAttrs["stage"] = stageOptionId;
      } else if (rawAttrs["stage"] !== undefined && rawAttrs["stage"] !== null) {
        stageOptionId = String(rawAttrs["stage"]);
      }

      const { merged, allDefs } = await validateAndMergeCustomAttributes(
        ctx.tx,
        ctx.organizationId,
        "list",
        list.id,
        {},
        rawAttrs,
        { enforceRequired: true },
      );

      const [maxPos] = await ctx.tx
        .select({
          max: sql<number>`coalesce(max(${crmListEntries.position}), -1)::int`,
        })
        .from(crmListEntries)
        .where(
          and(
            eq(crmListEntries.organizationId, ctx.organizationId),
            eq(crmListEntries.listId, list.id),
          ),
        );

      const now = new Date();
      const entryId = randomUUID();
      const [row] = await ctx.tx
        .insert(crmListEntries)
        .values({
          organizationId: ctx.organizationId,
          id: entryId,
          listId: list.id,
          targetKind: input.targetKind,
          targetId: input.targetId,
          stageOptionId,
          attributes: merged,
          position: (maxPos?.max ?? -1) + 1,
          createdBy: ctx.actor.id,
          version: 1,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      await syncAttributeValues(
        ctx.tx,
        ctx.organizationId,
        "list_entry",
        entryId,
        allDefs,
        merged,
      );

      await publishListEntryChanged(ctx, {
        listId: list.id,
        listName: list.name,
        entryId,
        targetKind: input.targetKind,
        targetId: input.targetId,
        change: "added",
        previousStageOptionId: null,
        stageOptionId,
      });

      return (await hydrateEntries(ctx.tx, ctx.organizationId, list, [row!]))[0]!;
    },
  });

  actions.register("crm", {
    name: "crm.listEntry.update",
    description:
      "Update a list entry's stage, list-local attributes, or position and emit crm.listEntry.changed.",
    permission: "customer:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    input: CrmListEntryUpdate,
    output: CrmListEntry,
    touches: (_, entry) => [
      {
        module: "crm",
        type: entry.targetKind === "custom_record" ? "custom-record" : entry.targetKind,
        id: entry.targetId,
      },
      { module: "crm", type: "list", id: entry.listId },
    ],
    handler: async ({ id, expectedVersion, ...input }, ctx) => {
      const [existing] = await ctx.tx
        .select()
        .from(crmListEntries)
        .where(
          and(
            eq(crmListEntries.organizationId, ctx.organizationId),
            eq(crmListEntries.id, id),
          ),
        )
        .for("update");
      if (!existing || existing.version !== expectedVersion) stale();
      requireTargetPermission(ctx, existing.targetKind as CrmTargetKindType, false);

      const [list] = await ctx.tx
        .select()
        .from(crmLists)
        .where(
          and(
            eq(crmLists.organizationId, ctx.organizationId),
            eq(crmLists.id, existing.listId),
          ),
        );
      if (!list) throw new ActionError("NOT_FOUND", "CRM list is unavailable");

      let nextStageOptionId = existing.stageOptionId;
      const attrsPatch: Record<string, unknown> = input.attributes
        ? { ...input.attributes }
        : {};
      const hasAttrsPatch = input.attributes !== undefined;

      if (input.stageOptionId !== undefined) {
        nextStageOptionId = input.stageOptionId;
        attrsPatch["stage"] = input.stageOptionId;
      } else if (hasAttrsPatch && Object.hasOwn(attrsPatch, "stage")) {
        nextStageOptionId =
          attrsPatch["stage"] === null || attrsPatch["stage"] === undefined
            ? null
            : String(attrsPatch["stage"]);
      }

      const shouldUpdateAttrs =
        hasAttrsPatch || input.stageOptionId !== undefined;
      const { merged, allDefs } = await validateAndMergeCustomAttributes(
        ctx.tx,
        ctx.organizationId,
        "list",
        list.id,
        existing.attributes ?? {},
        shouldUpdateAttrs ? attrsPatch : undefined,
      );

      const [row] = await ctx.tx
        .update(crmListEntries)
        .set({
          stageOptionId: nextStageOptionId,
          ...(shouldUpdateAttrs ? { attributes: merged } : {}),
          ...(input.position !== undefined ? { position: input.position } : {}),
          version: expectedVersion + 1,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(crmListEntries.organizationId, ctx.organizationId),
            eq(crmListEntries.id, id),
          ),
        )
        .returning();

      if (shouldUpdateAttrs) {
        await syncAttributeValues(
          ctx.tx,
          ctx.organizationId,
          "list_entry",
          id,
          allDefs,
          merged,
        );
      }

      await publishListEntryChanged(ctx, {
        listId: list.id,
        listName: list.name,
        entryId: row!.id,
        targetKind: row!.targetKind as CrmTargetKindType,
        targetId: row!.targetId,
        change: "updated",
        previousStageOptionId: existing.stageOptionId,
        stageOptionId: row!.stageOptionId,
      });

      return (await hydrateEntries(ctx.tx, ctx.organizationId, list, [row!]))[0]!;
    },
  });

  actions.register("crm", {
    name: "crm.listEntry.remove",
    description: "Remove an entry from a CRM list and emit crm.listEntry.changed.",
    permission: "customer:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    input: CrmListEntryRemove,
    output: z.object({ id: z.uuid() }),
    handler: async (input, ctx) => {
      const [existing] = await ctx.tx
        .select()
        .from(crmListEntries)
        .where(
          and(
            eq(crmListEntries.organizationId, ctx.organizationId),
            eq(crmListEntries.id, input.id),
          ),
        )
        .for("update");
      if (!existing || existing.version !== input.expectedVersion) stale();
      requireTargetPermission(ctx, existing.targetKind as CrmTargetKindType, false);

      const [list] = await ctx.tx
        .select()
        .from(crmLists)
        .where(
          and(
            eq(crmLists.organizationId, ctx.organizationId),
            eq(crmLists.id, existing.listId),
          ),
        );

      await ctx.tx
        .delete(crmAttributeValues)
        .where(
          and(
            eq(crmAttributeValues.organizationId, ctx.organizationId),
            eq(crmAttributeValues.targetKind, "list_entry"),
            eq(crmAttributeValues.targetId, existing.id),
          ),
        );
      await ctx.tx
        .delete(crmListEntries)
        .where(
          and(
            eq(crmListEntries.organizationId, ctx.organizationId),
            eq(crmListEntries.id, existing.id),
          ),
        );

      await publishListEntryChanged(ctx, {
        listId: existing.listId,
        listName: list?.name ?? "",
        entryId: existing.id,
        targetKind: existing.targetKind as CrmTargetKindType,
        targetId: existing.targetId,
        change: "removed",
        previousStageOptionId: existing.stageOptionId,
        stageOptionId: null,
      });

      touchRecord(ctx, {
        module: "crm",
        type: existing.targetKind === "custom_record" ? "custom-record" : existing.targetKind,
        id: existing.targetId,
      });
      touchRecord(ctx, { module: "crm", type: "list", id: existing.listId });

      return { id: existing.id };
    },
  });

  /* Saved List Views */

  const personalOrSharedWrite = async (_: unknown, ctx: ActionContext) => {
    await requireWorkspaceMember(ctx);
  };

  actions.register("crm", {
    name: "crm.listView.list",
    description: "List personal and shared saved views for a CRM list.",
    permission: "customer:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: CrmListViewList,
    output: z.array(CrmListView),
    authorize: requireCrmReader,
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(crmListViews)
        .where(
          and(
            eq(crmListViews.organizationId, ctx.organizationId),
            eq(crmListViews.listId, input.listId),
            ctx.actor.kind === "user"
              ? or(
                  eq(crmListViews.scope, "shared"),
                  eq(crmListViews.ownerId, ctx.actor.id),
                )
              : eq(crmListViews.scope, "shared"),
          ),
        )
        .orderBy(asc(crmListViews.name), asc(crmListViews.id))
        .limit(100);
      return rows.map(toListView);
    },
  });

  actions.register("crm", {
    name: "crm.listView.create",
    description: "Save a personal or shared view for a CRM list.",
    permission: "customer:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    authorize: personalOrSharedWrite,
    input: CrmListViewCreate,
    output: CrmListView,
    handler: async (input, ctx) => {
      const [list] = await ctx.tx
        .select({ id: crmLists.id })
        .from(crmLists)
        .where(
          and(
            eq(crmLists.organizationId, ctx.organizationId),
            eq(crmLists.id, input.listId),
          ),
        );
      if (!list) throw new ActionError("NOT_FOUND", "CRM list is unavailable");
      const now = new Date();
      const [row] = await ctx.tx
        .insert(crmListViews)
        .values({
          organizationId: ctx.organizationId,
          id: randomUUID(),
          listId: input.listId,
          name: input.name,
          scope: input.scope ?? "personal",
          ownerId: ctx.actor.id,
          layout: input.layout ?? "table",
          config: input.config ?? {},
          version: 1,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return toListView(row!);
    },
  });

  actions.register("crm", {
    name: "crm.listView.update",
    description: "Update a saved list view using expectedVersion.",
    permission: "customer:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    authorize: personalOrSharedWrite,
    input: CrmListViewUpdate,
    output: CrmListView,
    handler: async ({ id, expectedVersion, ...input }, ctx) => {
      const [existing] = await ctx.tx
        .select()
        .from(crmListViews)
        .where(
          and(
            eq(crmListViews.organizationId, ctx.organizationId),
            eq(crmListViews.id, id),
          ),
        )
        .for("update");
      if (!existing) throw new ActionError("NOT_FOUND", "Saved list view is unavailable");
      if (existing.scope === "personal" && existing.ownerId !== ctx.actor.id) {
        throw new ActionError("FORBIDDEN", "Personal list views belong to their owner");
      }
      if (existing.version !== expectedVersion) stale();
      const [row] = await ctx.tx
        .update(crmListViews)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.scope !== undefined ? { scope: input.scope } : {}),
          ...(input.layout !== undefined ? { layout: input.layout } : {}),
          ...(input.config !== undefined ? { config: input.config } : {}),
          version: expectedVersion + 1,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(crmListViews.organizationId, ctx.organizationId),
            eq(crmListViews.id, id),
          ),
        )
        .returning();
      return toListView(row!);
    },
  });

  actions.register("crm", {
    name: "crm.listView.delete",
    description: "Delete a saved list view using expectedVersion.",
    permission: "customer:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    authorize: personalOrSharedWrite,
    input: CrmListViewDelete,
    output: z.object({ id: z.uuid() }),
    handler: async (input, ctx) => {
      const [existing] = await ctx.tx
        .select()
        .from(crmListViews)
        .where(
          and(
            eq(crmListViews.organizationId, ctx.organizationId),
            eq(crmListViews.id, input.id),
          ),
        )
        .for("update");
      if (!existing) throw new ActionError("NOT_FOUND", "Saved list view is unavailable");
      if (existing.scope === "personal" && existing.ownerId !== ctx.actor.id) {
        throw new ActionError("FORBIDDEN", "Personal list views belong to their owner");
      }
      if (existing.version !== input.expectedVersion) stale();
      await ctx.tx
        .delete(crmListViews)
        .where(
          and(
            eq(crmListViews.organizationId, ctx.organizationId),
            eq(crmListViews.id, input.id),
          ),
        );
      return { id: existing.id };
    },
  });
}
