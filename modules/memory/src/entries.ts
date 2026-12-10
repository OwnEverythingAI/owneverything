import { randomUUID } from "node:crypto";
import { and, desc, eq, lt, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
import {
  ActionError,
  isManagedAgent,
  managedAgents,
  requireManagedAgent,
  requireWorkspaceMember,
  workspaceMemberNames,
  type ActionContext,
  type ActionRegistry,
  type EventBus,
} from "@owneverything/core";
import {
  ArchiveMemoryEntry,
  CreateMemoryEntry,
  GetMemoryEntry,
  ListMemoryEntries,
  ListMemoryEntriesResult,
  ListMemoryEntryRevisions,
  ListMemoryEntryRevisionsResult,
  MemoryEntry,
  MemoryEntryRevision,
  PromoteThreadToMemoryEntry,
  SearchMemoryEntries,
  SearchMemoryEntriesResult,
  UpdateMemoryEntry,
  type BriefContent,
} from "@owneverything/contracts";
import {
  MemoryEntryArchived,
  MemoryEntryCreated,
  MemoryEntryUpdated,
} from "./index.ts";
import {
  channels,
  entries,
  entryRevisions,
  messages,
  threads,
} from "./schema.ts";

type Channel = typeof channels.$inferSelect;
type Thread = typeof threads.$inferSelect;

const scope = (table: { organizationId: AnyPgColumn }, ctx: ActionContext) =>
  eq(table.organizationId, ctx.organizationId);

const entryColumns = {
  id: entries.id,
  kind: entries.kind,
  title: entries.title,
  body: entries.body,
  scopeKind: entries.scopeKind,
  scopeId: entries.scopeId,
  scopeLabel: entries.scopeLabel,
  tags: entries.tags,
  status: entries.status,
  version: entries.version,
  sourceKind: entries.sourceKind,
  sourceRef: entries.sourceRef,
  threadId: entries.threadId,
  createdByKind: entries.createdByKind,
  createdById: entries.createdById,
  createdByName: entries.createdByName,
  createdRunId: entries.createdRunId,
  updatedByKind: entries.updatedByKind,
  updatedById: entries.updatedById,
  updatedByName: entries.updatedByName,
  updatedRunId: entries.updatedRunId,
  archivedByKind: entries.archivedByKind,
  archivedById: entries.archivedById,
  archivedAt: entries.archivedAt,
  createdAt: entries.createdAt,
  updatedAt: entries.updatedAt,
};

const revisionColumns = {
  entryId: entryRevisions.entryId,
  version: entryRevisions.version,
  changeKind: entryRevisions.changeKind,
  kind: entryRevisions.kind,
  title: entryRevisions.title,
  body: entryRevisions.body,
  scopeKind: entryRevisions.scopeKind,
  scopeId: entryRevisions.scopeId,
  scopeLabel: entryRevisions.scopeLabel,
  tags: entryRevisions.tags,
  status: entryRevisions.status,
  sourceKind: entryRevisions.sourceKind,
  sourceRef: entryRevisions.sourceRef,
  authorActorKind: entryRevisions.authorActorKind,
  authorActorId: entryRevisions.authorActorId,
  authorName: entryRevisions.authorName,
  runId: entryRevisions.runId,
  changeNote: entryRevisions.changeNote,
  createdAt: entryRevisions.createdAt,
};

function normalizeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const clean = raw.trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function normalizeScope(
  scopeKind: "workspace" | "customer" | "project",
  scopeId: string | null | undefined,
  scopeLabel: string | null | undefined,
) {
  const cleanId = scopeId?.trim() || null;
  const cleanLabel = scopeLabel?.trim() || null;
  if (scopeKind === "workspace" && cleanId !== null) {
    throw new ActionError(
      "INVALID_INPUT",
      "Workspace-scoped memory entries cannot specify a scopeId",
    );
  }
  return { scopeId: cleanId, scopeLabel: cleanLabel };
}

function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function encodeTsCursor(updatedAt: string, id: string): string {
  return `ts:${updatedAt}|${id}`;
}

function decodeTsCursor(cursor: string): { updatedAt: string; id: string } {
  const raw = cursor.startsWith("ts:") ? cursor.slice(3) : cursor;
  const parts = raw.split("|");
  if (parts.length !== 2) {
    throw new ActionError("INVALID_INPUT", "Invalid pagination cursor");
  }
  const [updatedAt, id] = parts;
  if (
    !z.iso.datetime().safeParse(updatedAt).success ||
    !z.uuid().safeParse(id).success
  ) {
    throw new ActionError("INVALID_INPUT", "Invalid pagination cursor");
  }
  return { updatedAt: updatedAt!, id: id! };
}

function encodeFtsCursor(rank: number, updatedAt: string, id: string): string {
  return `fts:${rank}|${updatedAt}|${id}`;
}

function decodeFtsCursor(cursor: string): {
  rank: number;
  updatedAt: string;
  id: string;
} {
  if (!cursor.startsWith("fts:")) {
    throw new ActionError("INVALID_INPUT", "Invalid search pagination cursor");
  }
  const parts = cursor.slice(4).split("|");
  if (parts.length !== 3) {
    throw new ActionError("INVALID_INPUT", "Invalid search pagination cursor");
  }
  const [rankRaw, updatedAt, id] = parts;
  const rank = Number(rankRaw);
  if (
    !Number.isFinite(rank) ||
    !z.iso.datetime().safeParse(updatedAt).success ||
    !z.uuid().safeParse(id).success
  ) {
    throw new ActionError("INVALID_INPUT", "Invalid search pagination cursor");
  }
  return { rank, updatedAt: updatedAt!, id: id! };
}

function formatBriefBody(brief: z.infer<typeof BriefContent>): string {
  const sections = [
    `## Problem\n${brief.problem}`,
    brief.constraints ? `## Constraints\n${brief.constraints}` : "",
    `## Acceptance criteria\n${brief.acceptanceCriteria}`,
    brief.openQuestions ? `## Open questions\n${brief.openQuestions}` : "",
  ].filter(Boolean);
  return sections.join("\n\n");
}

export function installEntries(
  registry: { actions: ActionRegistry; bus: EventBus },
  helpers: {
    owned: (
      id: string,
      ctx: ActionContext,
      write?: boolean,
      lock?: boolean,
    ) => Promise<{ t: Thread; c: Channel }>;
    sourceUrl: (c: Channel, ts: string) => string;
  },
) {
  const { actions, bus } = registry;

  async function authorizeRead(ctx: ActionContext) {
    if (ctx.actor.kind === "user") {
      await requireWorkspaceMember(ctx);
      return;
    }
    if (ctx.actor.kind === "agent") {
      if (await isManagedAgent(ctx)) {
        await requireManagedAgent(ctx);
      }
      return;
    }
    if (ctx.actor.kind === "service") {
      return;
    }
    throw new ActionError(
      "FORBIDDEN",
      "A workspace member or authorized agent is required",
    );
  }

  async function authorizeWrite(ctx: ActionContext) {
    if (ctx.actor.kind === "user") {
      const role = await requireWorkspaceMember(ctx);
      if (role === "viewer") {
        throw new ActionError("FORBIDDEN", "An owner or editor is required");
      }
      return;
    }
    if (ctx.actor.kind === "agent") {
      if (await isManagedAgent(ctx)) {
        const identity = await requireManagedAgent(ctx);
        if (identity.role === "viewer") {
          throw new ActionError(
            "FORBIDDEN",
            "Managed agent responsible member cannot be a viewer for writes",
          );
        }
      }
      return;
    }
    if (ctx.actor.kind === "service") {
      return;
    }
    throw new ActionError(
      "FORBIDDEN",
      "An owner, editor, or authorized agent is required",
    );
  }

  async function resolveAuthor(ctx: ActionContext, inputRunId?: string | null) {
    const actorRunId =
      ctx.actor.kind === "agent" ? (ctx.actor.runId ?? null) : null;
    const runId = inputRunId?.trim() || actorRunId;
    if (ctx.actor.kind === "user") {
      const [member] = await workspaceMemberNames(ctx.tx, ctx.organizationId, [
        ctx.actor.id,
      ]);
      return {
        kind: "user" as const,
        id: ctx.actor.id,
        name: member?.name ?? ctx.actor.id,
        runId,
      };
    }
    if (ctx.actor.kind === "agent") {
      const [agent] = await ctx.tx
        .select({ name: managedAgents.name })
        .from(managedAgents)
        .where(
          and(
            eq(managedAgents.organizationId, ctx.organizationId),
            eq(managedAgents.agentId, ctx.actor.id),
          ),
        )
        .limit(1);
      return {
        kind: "agent" as const,
        id: ctx.actor.id,
        name: agent?.name ?? ctx.actor.id,
        runId,
      };
    }
    return {
      kind: "service" as const,
      id: ctx.actor.id,
      name: ctx.actor.id,
      runId,
    };
  }

  async function publishEntryEvent(
    eventType:
      | typeof MemoryEntryCreated.type
      | typeof MemoryEntryUpdated.type
      | typeof MemoryEntryArchived.type,
    row: z.infer<typeof MemoryEntry>,
    ctx: ActionContext,
    occurredAt: string,
  ) {
    await bus.publish(
      {
        id: randomUUID(),
        type: eventType,
        aggregateId: row.id,
        organizationId: ctx.organizationId,
        occurredAt,
        actor: ctx.actor,
        payload: {
          id: row.id,
          kind: row.kind,
          scopeKind: row.scopeKind,
          scopeId: row.scopeId,
          status: row.status,
          sourceKind: row.sourceKind,
          version: row.version,
        },
      },
      { tx: ctx.tx },
    );
  }

  async function appendRevision(
    entry: z.infer<typeof MemoryEntry>,
    changeKind: "created" | "updated" | "archived" | "restored" | "promoted",
    author: {
      kind: "user" | "agent" | "service";
      id: string;
      name: string | null;
      runId: string | null;
    },
    changeNote: string | null,
    createdAt: string,
    ctx: ActionContext,
  ) {
    await ctx.tx.insert(entryRevisions).values({
      organizationId: ctx.organizationId,
      entryId: entry.id,
      version: entry.version,
      changeKind,
      kind: entry.kind,
      title: entry.title,
      body: entry.body,
      scopeKind: entry.scopeKind,
      scopeId: entry.scopeId,
      scopeLabel: entry.scopeLabel,
      tags: entry.tags,
      status: entry.status,
      sourceKind: entry.sourceKind,
      sourceRef: entry.sourceRef,
      authorActorKind: author.kind,
      authorActorId: author.id,
      authorName: author.name,
      runId: author.runId,
      changeNote,
      createdAt,
    });
  }

  function buildFilterConditions(
    filters: {
      status: "active" | "archived" | "all";
      kind?: "fact" | "decision" | "playbook" | "learning" | undefined;
      scopeKind?: "workspace" | "customer" | "project" | undefined;
      scopeId?: string | undefined;
      tag?: string | undefined;
    },
    ctx: ActionContext,
  ): SQL[] {
    const conditions: SQL[] = [scope(entries, ctx)];
    if (filters.status !== "all") {
      conditions.push(eq(entries.status, filters.status));
    }
    if (filters.kind) {
      conditions.push(eq(entries.kind, filters.kind));
    }
    if (filters.scopeKind) {
      conditions.push(eq(entries.scopeKind, filters.scopeKind));
    }
    if (filters.scopeId) {
      conditions.push(eq(entries.scopeId, filters.scopeId));
    }
    if (filters.tag) {
      const cleanTag = filters.tag.trim().toLowerCase();
      if (cleanTag) {
        conditions.push(
          sql`${entries.tags} @> ${JSON.stringify([cleanTag])}::jsonb`,
        );
      }
    }
    return conditions;
  }

  actions.register("memory", {
    name: "memory.entry.list",
    description:
      "List structured business memory entries with optional kind, scope, tag, and status filters in newest-updated order.",
    permission: "memory:read",
    mutation: false,
    riskTier: "read",
    managedAgentCallable: false,
    input: ListMemoryEntries,
    output: ListMemoryEntriesResult,
    authorize: async (_, ctx) => {
      await authorizeRead(ctx);
    },
    handler: async (input, ctx) => {
      const conditions = buildFilterConditions(input, ctx);
      if (input.after) {
        const cursor = decodeTsCursor(input.after);
        conditions.push(
          or(
            lt(entries.updatedAt, cursor.updatedAt),
            and(
              eq(entries.updatedAt, cursor.updatedAt),
              lt(entries.id, cursor.id),
            ),
          )!,
        );
      }
      const rows = await ctx.tx
        .select(entryColumns)
        .from(entries)
        .where(and(...conditions))
        .orderBy(desc(entries.updatedAt), desc(entries.id))
        .limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      const last = page.at(-1);
      return {
        rows: page.map((r) => MemoryEntry.parse(r)),
        nextAfter:
          rows.length > input.limit && last
            ? encodeTsCursor(last.updatedAt, last.id)
            : null,
      };
    },
  });

  actions.register("memory", {
    name: "memory.entry.get",
    description:
      "Read one structured business memory entry with its provenance metadata and current version.",
    permission: "memory:read",
    mutation: false,
    riskTier: "read",
    input: GetMemoryEntry,
    output: MemoryEntry,
    authorize: async (_, ctx) => {
      await authorizeRead(ctx);
    },
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select(entryColumns)
        .from(entries)
        .where(and(scope(entries, ctx), eq(entries.id, input.id)));
      if (!row) {
        throw new ActionError("NOT_FOUND", "Knowledge entry not found");
      }
      return MemoryEntry.parse(row);
    },
  });

  actions.register("memory", {
    name: "memory.entry.search",
    description:
      "Search structured business memory entries by full-text query and optional kind, scope, tag, and status filters.",
    permission: "memory:read",
    mutation: false,
    riskTier: "read",
    // A member's AI client starts most work here (ADR 0076).
    agent: { alwaysLoad: true },
    input: SearchMemoryEntries,
    output: SearchMemoryEntriesResult,
    authorize: async (_, ctx) => {
      await authorizeRead(ctx);
    },
    handler: async (input, ctx) => {
      const conditions = buildFilterConditions(input, ctx);
      const trimmed = input.query?.trim() ?? "";
      if (!trimmed) {
        if (input.after) {
          const cursor = decodeTsCursor(input.after);
          conditions.push(
            or(
              lt(entries.updatedAt, cursor.updatedAt),
              and(
                eq(entries.updatedAt, cursor.updatedAt),
                lt(entries.id, cursor.id),
              ),
            )!,
          );
        }
        const rows = await ctx.tx
          .select(entryColumns)
          .from(entries)
          .where(and(...conditions))
          .orderBy(desc(entries.updatedAt), desc(entries.id))
          .limit(input.limit + 1);
        const page = rows.slice(0, input.limit);
        const last = page.at(-1);
        return {
          rows: page.map((r) => ({ ...MemoryEntry.parse(r), rank: 0 })),
          nextAfter:
            rows.length > input.limit && last
              ? encodeTsCursor(last.updatedAt, last.id)
              : null,
        };
      }

      const [tsInfo] = (await ctx.tx.execute(
        sql`select numnode(websearch_to_tsquery('english', ${trimmed}))::int as nodes`,
      )) as Array<{ nodes: number }>;

      if (tsInfo && tsInfo.nodes > 0) {
        const tsq = sql`websearch_to_tsquery('english', ${trimmed})`;
        const rankExpr = sql<number>`ts_rank_cd(${entries.searchVector}, ${tsq})::double precision`;
        conditions.push(sql`${entries.searchVector} @@ ${tsq}`);
        if (input.after) {
          const cursor = decodeFtsCursor(input.after);
          conditions.push(
            sql`(${rankExpr} < ${cursor.rank}::double precision OR (${rankExpr} = ${cursor.rank}::double precision AND (${entries.updatedAt} < ${cursor.updatedAt} OR (${entries.updatedAt} = ${cursor.updatedAt} AND ${entries.id} < ${cursor.id}))))`,
          );
        }
        const rows = await ctx.tx
          .select({
            ...entryColumns,
            rank: rankExpr,
          })
          .from(entries)
          .where(and(...conditions))
          .orderBy(
            sql`${rankExpr} DESC`,
            desc(entries.updatedAt),
            desc(entries.id),
          )
          .limit(input.limit + 1);
        const page = rows.slice(0, input.limit);
        const last = page.at(-1);
        return {
          rows: page.map((r) => {
            const { rank, ...entry } = r;
            return {
              ...MemoryEntry.parse(entry),
              rank: Number(rank),
            };
          }),
          nextAfter:
            rows.length > input.limit && last
              ? encodeFtsCursor(Number(last.rank), last.updatedAt, last.id)
              : null,
        };
      }

      const pattern = `%${escapeLike(trimmed)}%`;
      conditions.push(
        sql`(${entries.title} ILIKE ${pattern} ESCAPE '\\' OR ${entries.body} ILIKE ${pattern} ESCAPE '\\' OR ${entries.tagsText} ILIKE ${pattern} ESCAPE '\\' OR coalesce(${entries.scopeLabel}, '') ILIKE ${pattern} ESCAPE '\\')`,
      );
      if (input.after) {
        const cursor = decodeTsCursor(input.after);
        conditions.push(
          or(
            lt(entries.updatedAt, cursor.updatedAt),
            and(
              eq(entries.updatedAt, cursor.updatedAt),
              lt(entries.id, cursor.id),
            ),
          )!,
        );
      }
      const rows = await ctx.tx
        .select(entryColumns)
        .from(entries)
        .where(and(...conditions))
        .orderBy(desc(entries.updatedAt), desc(entries.id))
        .limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      const last = page.at(-1);
      return {
        rows: page.map((r) => ({ ...MemoryEntry.parse(r), rank: 0 })),
        nextAfter:
          rows.length > input.limit && last
            ? encodeTsCursor(last.updatedAt, last.id)
            : null,
      };
    },
  });

  actions.register("memory", {
    name: "memory.entry.revisions",
    description:
      "List revision history snapshots and provenance for a knowledge entry, newest version first.",
    permission: "memory:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ListMemoryEntryRevisions,
    output: ListMemoryEntryRevisionsResult,
    authorize: async (_, ctx) => {
      await authorizeRead(ctx);
    },
    handler: async (input, ctx) => {
      const [existing] = await ctx.tx
        .select({ id: entries.id })
        .from(entries)
        .where(and(scope(entries, ctx), eq(entries.id, input.id)));
      if (!existing) {
        throw new ActionError("NOT_FOUND", "Knowledge entry not found");
      }
      const conditions: SQL[] = [
        scope(entryRevisions, ctx),
        eq(entryRevisions.entryId, input.id),
      ];
      if (input.after !== undefined) {
        conditions.push(lt(entryRevisions.version, input.after));
      }
      const rows = await ctx.tx
        .select(revisionColumns)
        .from(entryRevisions)
        .where(and(...conditions))
        .orderBy(desc(entryRevisions.version))
        .limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      return {
        rows: page.map((r) => MemoryEntryRevision.parse(r)),
        nextAfter:
          rows.length > input.limit ? page.at(-1)!.version : null,
      };
    },
  });

  actions.register("memory", {
    name: "memory.entry.create",
    description:
      "Create a structured business memory entry (fact, decision, playbook, or learning) with provenance.",
    permission: "memory:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: CreateMemoryEntry,
    output: MemoryEntry,
    touches: (_, entry) => [{ module: "memory", type: "entry", id: entry.id }],
    authorize: async (_, ctx) => {
      await authorizeWrite(ctx);
    },
    handler: async (input, ctx) => {
      const { scopeId, scopeLabel } = normalizeScope(
        input.scopeKind,
        input.scopeId,
        input.scopeLabel,
      );
      const normalizedTags = normalizeTags(input.tags);
      const author = await resolveAuthor(ctx, input.runId);
      const sourceKind =
        input.sourceKind ??
        (ctx.actor.kind === "agent"
          ? "agent"
          : ctx.actor.kind === "service"
            ? "external"
            : "manual");
      const sourceRef = input.sourceRef?.trim() || null;
      const now = new Date().toISOString();
      const id = randomUUID();

      const [inserted] = await ctx.tx
        .insert(entries)
        .values({
          organizationId: ctx.organizationId,
          id,
          kind: input.kind,
          title: input.title,
          body: input.body,
          scopeKind: input.scopeKind,
          scopeId,
          scopeLabel,
          tags: normalizedTags,
          tagsText: normalizedTags.join(" "),
          status: "active",
          version: 1,
          sourceKind,
          sourceRef,
          threadId: null,
          createdByKind: author.kind,
          createdById: author.id,
          createdByName: author.name,
          createdRunId: author.runId,
          updatedByKind: author.kind,
          updatedById: author.id,
          updatedByName: author.name,
          updatedRunId: author.runId,
          archivedByKind: null,
          archivedById: null,
          archivedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning(entryColumns);

      const entry = MemoryEntry.parse(inserted!);
      await appendRevision(
        entry,
        "created",
        author,
        input.changeNote?.trim() || null,
        now,
        ctx,
      );
      await publishEntryEvent(MemoryEntryCreated.type, entry, ctx, now);
      return entry;
    },
  });

  actions.register("memory", {
    name: "memory.entry.update",
    description:
      "Update a structured business memory entry using optimistic concurrency (expectedVersion) and partial fields.",
    permission: "memory:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: UpdateMemoryEntry,
    output: MemoryEntry,
    touches: (_, entry) => [{ module: "memory", type: "entry", id: entry.id }],
    authorize: async (_, ctx) => {
      await authorizeWrite(ctx);
    },
    handler: async (input, ctx) => {
      const [existing] = await ctx.tx
        .select(entryColumns)
        .from(entries)
        .where(and(scope(entries, ctx), eq(entries.id, input.id)))
        .for("update");
      if (!existing) {
        throw new ActionError("NOT_FOUND", "Knowledge entry not found");
      }
      if (existing.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Knowledge entry changed; reload the latest version before saving",
        );
      }
      const nextScopeKind = input.scopeKind ?? existing.scopeKind;
      const nextScopeIdRaw =
        input.scopeId !== undefined
          ? input.scopeId
          : nextScopeKind === "workspace" && existing.scopeKind !== "workspace"
            ? null
            : existing.scopeId;
      const nextScopeLabelRaw =
        input.scopeLabel !== undefined ? input.scopeLabel : existing.scopeLabel;
      const { scopeId, scopeLabel } = normalizeScope(
        nextScopeKind,
        nextScopeIdRaw,
        nextScopeLabelRaw,
      );
      const nextTags =
        input.tags !== undefined ? normalizeTags(input.tags) : existing.tags;
      const nextSourceKind = input.sourceKind ?? existing.sourceKind;
      const nextSourceRef =
        input.sourceRef !== undefined
          ? input.sourceRef?.trim() || null
          : existing.sourceRef;

      const author = await resolveAuthor(ctx, input.runId);
      const now = new Date().toISOString();

      const [updated] = await ctx.tx
        .update(entries)
        .set({
          kind: input.kind ?? existing.kind,
          title: input.title ?? existing.title,
          body: input.body ?? existing.body,
          scopeKind: nextScopeKind,
          scopeId,
          scopeLabel,
          tags: nextTags,
          tagsText: nextTags.join(" "),
          sourceKind: nextSourceKind,
          sourceRef: nextSourceRef,
          version: existing.version + 1,
          updatedByKind: author.kind,
          updatedById: author.id,
          updatedByName: author.name,
          updatedRunId: author.runId,
          updatedAt: now,
        })
        .where(and(scope(entries, ctx), eq(entries.id, existing.id)))
        .returning(entryColumns);

      const entry = MemoryEntry.parse(updated!);
      await appendRevision(
        entry,
        "updated",
        author,
        input.changeNote?.trim() || null,
        now,
        ctx,
      );
      await publishEntryEvent(MemoryEntryUpdated.type, entry, ctx, now);
      return entry;
    },
  });

  actions.register("memory", {
    name: "memory.entry.archive",
    description:
      "Archive or restore a structured business memory entry using optimistic concurrency (expectedVersion).",
    permission: "memory:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: ArchiveMemoryEntry,
    output: MemoryEntry,
    touches: (_, entry) => [{ module: "memory", type: "entry", id: entry.id }],
    authorize: async (_, ctx) => {
      await authorizeWrite(ctx);
    },
    handler: async (input, ctx) => {
      const [existing] = await ctx.tx
        .select(entryColumns)
        .from(entries)
        .where(and(scope(entries, ctx), eq(entries.id, input.id)))
        .for("update");
      if (!existing) {
        throw new ActionError("NOT_FOUND", "Knowledge entry not found");
      }
      if (existing.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Knowledge entry changed; reload the latest version before continuing",
        );
      }
      const nextStatus = input.archived ? "archived" : "active";
      if (existing.status === nextStatus) {
        throw new ActionError(
          "CONFLICT",
          input.archived
            ? "Knowledge entry is already archived"
            : "Knowledge entry is already active",
        );
      }
      const author = await resolveAuthor(ctx, input.runId);
      const now = new Date().toISOString();

      const [updated] = await ctx.tx
        .update(entries)
        .set({
          status: nextStatus,
          version: existing.version + 1,
          updatedByKind: author.kind,
          updatedById: author.id,
          updatedByName: author.name,
          updatedRunId: author.runId,
          archivedByKind: input.archived ? author.kind : null,
          archivedById: input.archived ? author.id : null,
          archivedAt: input.archived ? now : null,
          updatedAt: now,
        })
        .where(and(scope(entries, ctx), eq(entries.id, existing.id)))
        .returning(entryColumns);

      const entry = MemoryEntry.parse(updated!);
      await appendRevision(
        entry,
        input.archived ? "archived" : "restored",
        author,
        input.changeNote?.trim() || null,
        now,
        ctx,
      );
      await publishEntryEvent(
        input.archived ? MemoryEntryArchived.type : MemoryEntryUpdated.type,
        entry,
        ctx,
        now,
      );
      return entry;
    },
  });

  actions.register("memory", {
    name: "memory.entry.promoteThread",
    description:
      "Promote a captured Slack thread or its reviewed brief into a structured shared business memory entry.",
    permission: "memory:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    input: PromoteThreadToMemoryEntry,
    output: MemoryEntry,
    touches: (input, entry) => [
      { module: "memory", type: "entry", id: entry.id },
      { module: "memory", type: "thread", id: input.threadId },
    ],
    authorize: async (input, ctx) => {
      await helpers.owned(input.threadId, ctx, true);
    },
    handler: async (input, ctx) => {
      const { t, c } = await helpers.owned(input.threadId, ctx, true, true);
      const { scopeId, scopeLabel } = normalizeScope(
        input.scopeKind,
        input.scopeId,
        input.scopeLabel,
      );
      let body = input.body?.trim();
      if (!body) {
        if (t.brief) {
          body = formatBriefBody(t.brief);
        } else {
          const captured = await ctx.tx
            .select({
              authorId: messages.authorId,
              text: messages.text,
            })
            .from(messages)
            .where(
              and(
                scope(messages, ctx),
                eq(messages.threadId, t.id),
                eq(messages.deleted, false),
              ),
            )
            .orderBy(messages.ts)
            .limit(50);
          if (!captured.length) {
            throw new ActionError(
              "CONFLICT",
              "No brief or remaining source messages to promote",
            );
          }
          body = captured
            .map((m) => `${m.authorId ?? "Slack user"}: ${m.text}`)
            .join("\n\n");
        }
      }
      const title =
        input.title?.trim() ||
        t.brief?.title ||
        `Slack thread ${t.rootTs} (${c.name})`;
      const normalizedTags = normalizeTags(input.tags);
      const author = await resolveAuthor(ctx, null);
      const now = new Date().toISOString();
      const id = randomUUID();
      const sourceRef = helpers.sourceUrl(c, t.rootTs);

      const [inserted] = await ctx.tx
        .insert(entries)
        .values({
          organizationId: ctx.organizationId,
          id,
          kind: input.kind,
          title,
          body,
          scopeKind: input.scopeKind,
          scopeId,
          scopeLabel,
          tags: normalizedTags,
          tagsText: normalizedTags.join(" "),
          status: "active",
          version: 1,
          sourceKind: "slack_thread",
          sourceRef,
          threadId: t.id,
          createdByKind: author.kind,
          createdById: author.id,
          createdByName: author.name,
          createdRunId: author.runId,
          updatedByKind: author.kind,
          updatedById: author.id,
          updatedByName: author.name,
          updatedRunId: author.runId,
          archivedByKind: null,
          archivedById: null,
          archivedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning(entryColumns);

      const entry = MemoryEntry.parse(inserted!);
      await appendRevision(
        entry,
        "promoted",
        author,
        input.changeNote?.trim() || `Promoted from Slack thread ${t.rootTs}`,
        now,
        ctx,
      );
      await publishEntryEvent(MemoryEntryCreated.type, entry, ctx, now);
      return entry;
    },
  });
}
