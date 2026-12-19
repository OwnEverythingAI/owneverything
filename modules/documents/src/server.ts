import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  ilike,
  isNull,
  lt,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  companies,
  isAppEnabled,
  isWorkspaceMember,
  workspaceMemberNames,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import {
  CreateDocument,
  CreateDocumentFile,
  CreateDocumentSpace,
  DOCUMENT_BODY_MAX_LENGTH,
  DocumentCover,
  DocumentFields,
  DocumentId,
  DocumentRecord,
  DocumentRevision,
  DocumentRevisionMode,
  DocumentSpace,
  ListDocuments,
  ListDocumentTemplates,
  MoveDocument,
  RevisionId,
  UpdateDocument,
  UpdateDocumentFile,
  ProjectRecord,
  TicketRecord,
  WorkspaceCompany,
} from "@owneverything/contracts";
import { prompts } from "./ask-ai.ts";
import { manifest } from "./index.ts";
import { migrateDocuments } from "./migrate.ts";
import { document, member, readableSpace, space } from "./access.ts";
import { registerBacklinks } from "./backlinks.ts";
import { registerComments } from "./comments.ts";
import { rankBetween } from "./position.ts";
import { extractReferences } from "./references.ts";
import { documents, grants, references, revisions, spaces } from "./schema.ts";
import { registerDocumentSearch } from "./search.ts";
import { registerDocumentStats } from "./stats.ts";
import { applyTemplate } from "./templates.ts";

/** Records a document mutation touched (ADR 0060). */
const documentTouches = (_: unknown, document: { id: string }) => [
  { module: "documents", type: "document", id: document.id },
];

export const serverPlugin: ServerPlugin = {
  manifest,
  migrate: migrateDocuments,
  migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
  install({ actions, bus, prompts: registry }) {
    for (const prompt of prompts) registry?.register("documents", prompt);
    registerDocumentSearch(actions);
    registerDocumentStats(actions);
    registerComments({ actions, bus });
    registerBacklinks(actions);
    const access =
      (write = false) =>
      async (input: { id: string }, ctx: ActionContext) => {
        if (write && ctx.actor.kind === "agent")
          throw new ActionError(
            "FORBIDDEN",
            "Agents cannot modify existing documents",
          );
        const d = await document(input.id, ctx, write);
        if (ctx.actor.kind === "agent" && d.kind !== "page")
          throw new ActionError("FORBIDDEN", "Agents can only read pages");
      };
    async function revision(id: string, version: number, ctx: ActionContext) {
      const [r] = await ctx.tx
        .select()
        .from(revisions)
        .where(
          and(
            eq(revisions.organizationId, ctx.organizationId),
            eq(revisions.documentId, id),
            eq(revisions.version, version),
          ),
        );
      if (!r) throw new ActionError("NOT_FOUND", "Revision is unavailable");
      return r;
    }
    async function links(
      input: {
        companyId?: string | null | undefined;
        projectId?: string | null | undefined;
        ticketId?: string | null | undefined;
      },
      ctx: ActionContext,
    ) {
      if (input.companyId) {
        if (!ctx.permissions.includes("customer:read"))
          throw new ActionError("FORBIDDEN", "Company read access is required");
        const [c] = await ctx.tx
          .select()
          .from(companies)
          .where(
            and(
              eq(companies.organizationId, ctx.organizationId),
              eq(companies.id, input.companyId),
            ),
          );
        if (!c)
          throw new ActionError("INVALID_INPUT", "Company is unavailable");
      }
      if (input.projectId) {
        if (!actions.plugins.get("projects"))
          throw new ActionError(
            "INVALID_INPUT",
            "Projects is not enabled; remove the project link to save",
          );
        const p = ProjectRecord.nullable().parse(
          await actions.invoke(
            "projects.project.get",
            { id: input.projectId },
            ctx,
          ),
        );
        if (!p)
          throw new ActionError("INVALID_INPUT", "Project is unavailable");
      }
      if (input.ticketId) {
        if (!actions.plugins.get("support"))
          throw new ActionError(
            "INVALID_INPUT",
            "Support is not enabled; remove the ticket link to save",
          );
        TicketRecord.parse(
          await actions.invoke(
            "support.ticket.get",
            { id: input.ticketId },
            ctx,
          ),
        );
      }
    }
    async function publish(type: string, id: string, ctx: ActionContext) {
      await bus.publish(
        {
          id: randomUUID(),
          type,
          aggregateId: id,
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          occurredAt: new Date().toISOString(),
          payload: { id },
        },
        { tx: ctx.tx },
      );
    }
    async function saveRevision(
      d: typeof documents.$inferSelect,
      ctx: ActionContext,
      options: {
        file?: { fileName: string; data: string } | undefined;
        revisionMode?: z.infer<typeof DocumentRevisionMode> | undefined;
      } = {},
    ) {
      const mode = options.revisionMode ?? "checkpoint";
      let coalesced = false;
      if (mode === "auto" && !options.file) {
        const [latest] = await ctx.tx
          .select()
          .from(revisions)
          .where(
            and(
              eq(revisions.organizationId, ctx.organizationId),
              eq(revisions.documentId, d.id),
            ),
          )
          .orderBy(desc(revisions.version))
          .limit(1)
          .for("update");
        if (
          latest &&
          latest.version > 1 &&
          latest.revisionMode === "auto" &&
          latest.author.kind === ctx.actor.kind &&
          latest.author.id === ctx.actor.id &&
          Date.parse(d.updatedAt) - Date.parse(latest.createdAt) <= 5 * 60 * 1000
        ) {
          await ctx.tx
            .update(revisions)
            .set({
              version: d.version,
              title: d.title,
              body: d.body,
              updatedAt: d.updatedAt,
            })
            .where(
              and(
                eq(revisions.organizationId, ctx.organizationId),
                eq(revisions.documentId, d.id),
                eq(revisions.version, latest.version),
              ),
            );
          coalesced = true;
        }
      }
      if (!coalesced) {
        await ctx.tx.insert(revisions).values({
          organizationId: ctx.organizationId,
          documentId: d.id,
          version: d.version,
          title: d.title,
          body: d.body,
          fileName: options.file?.fileName ?? null,
          data: options.file?.data ?? null,
          revisionMode: mode,
          createdAt: d.updatedAt,
          updatedAt: d.updatedAt,
          author: ctx.actor,
        });
      }
      // Backlinks follow the current revision only (ADR 0051).
      await ctx.tx
        .delete(references)
        .where(
          and(
            eq(references.organizationId, ctx.organizationId),
            eq(references.documentId, d.id),
          ),
        );
      const found =
        d.kind === "page" ? extractReferences(d.body, d.id) : [];
      if (found.length)
        await ctx.tx.insert(references).values(
          found.map((target) => ({
            organizationId: ctx.organizationId,
            documentId: d.id,
            targetModule: target.module,
            targetType: target.type,
            targetId: target.id,
          })),
        );
      await publish("documents.document.changed", d.id, ctx);
      return DocumentRecord.parse(d);
    }
    function validateFile(file: { data: string }) {
      if (Buffer.from(file.data, "base64").toString("base64") !== file.data)
        throw new ActionError("INVALID_INPUT", "Invalid file encoding");
      if (Buffer.from(file.data, "base64").length > 5 * 1024 * 1024)
        throw new ActionError("INVALID_INPUT", "Files must be at most 5 MiB");
    }
    function validateCover(cover: DocumentCover | null | undefined) {
      if (cover === undefined || cover === null) return;
      if (cover.type === "color") {
        if (
          /^#[0-9a-fA-F]{3,8}$/.test(cover.value) ||
          /^[a-z0-9-]+$/i.test(cover.value)
        )
          return;
        throw new ActionError("INVALID_INPUT", "Invalid cover color");
      }
      if (cover.type === "gradient") {
        if (
          (/^[a-z0-9-]+$/i.test(cover.value) ||
            /^linear-gradient\([^;{}<>]+\)$/i.test(cover.value)) &&
          !/url\s*\(/i.test(cover.value)
        )
          return;
        throw new ActionError("INVALID_INPUT", "Invalid cover gradient");
      }
      if (cover.type === "image") {
        if (
          /^\/api\/document-files\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            cover.value,
          )
        )
          return;
        throw new ActionError("INVALID_INPUT", "Invalid cover image");
      }
      throw new ActionError("INVALID_INPUT", "Invalid cover");
    }
    async function validateParent(
      parentId: string | null | undefined,
      spaceId: string,
      selfId: string | null,
      ctx: ActionContext,
    ) {
      if (parentId === undefined || parentId === null) return;
      if (selfId !== null && parentId === selfId)
        throw new ActionError(
          "INVALID_INPUT",
          "A document cannot be its own parent",
        );
      const visited = new Set<string>();
      let currentId: string | null = parentId;
      for (let depth = 0; currentId !== null; depth++) {
        if (depth >= 100)
          throw new ActionError(
            "INVALID_INPUT",
            "Cannot move a page inside one of its descendants",
          );
        if (selfId !== null && currentId === selfId)
          throw new ActionError(
            "INVALID_INPUT",
            "Cannot move a page inside one of its descendants",
          );
        if (visited.has(currentId))
          throw new ActionError(
            "INVALID_INPUT",
            "Cannot move a page inside one of its descendants",
          );
        visited.add(currentId);
        const [row] = await ctx.tx
          .select({
            id: documents.id,
            kind: documents.kind,
            parentId: documents.parentId,
          })
          .from(documents)
          .where(
            and(
              eq(documents.organizationId, ctx.organizationId),
              eq(documents.spaceId, spaceId),
              eq(documents.id, currentId),
            ),
          );
        if (!row) {
          if (depth === 0)
            throw new ActionError("NOT_FOUND", "Parent page is unavailable");
          break;
        }
        if (depth === 0 && row.kind !== "page")
          throw new ActionError("INVALID_INPUT", "Parent must be a page");
        currentId = row.parentId;
      }
    }
    async function create(
      input:
        | z.infer<typeof CreateDocument>
        | z.infer<typeof CreateDocumentFile>,
      ctx: ActionContext,
    ) {
      await links(input, ctx);
      const file = "file" in input ? input.file : undefined;
      if (file) validateFile(file);
      const fields = DocumentFields.parse(input);
      validateCover(fields.cover);
      await validateParent(fields.parentId, input.spaceId, null, ctx);
      const now = new Date().toISOString();
      let body = "body" in input ? input.body : "";
      if ("templateId" in input && input.templateId) {
        if (body)
          throw new ActionError(
            "INVALID_INPUT",
            "A page created from a template starts from the template's text; leave the body empty",
          );
        // Reading the template rechecks the caller's current access to it.
        const t = await document(input.templateId, ctx);
        if (!t.template || t.kind !== "page")
          throw new ActionError("INVALID_INPUT", "Choose a template page");
        const [author] = await workspaceMemberNames(
          ctx.tx,
          ctx.organizationId,
          [ctx.actor.id],
        );
        body = applyTemplate(t.body, {
          title: fields.title,
          date: now.slice(0, 10),
          author: author?.name ?? "Workspace member",
        });
        if (body.length > DOCUMENT_BODY_MAX_LENGTH)
          throw new ActionError(
            "INVALID_INPUT",
            "The page would exceed 500,000 characters after filling in the template",
          );
      }
      let position = input.position;
      if (!position) {
        const [last] = await ctx.tx
          .select({ position: documents.position })
          .from(documents)
          .where(
            and(
              eq(documents.organizationId, ctx.organizationId),
              eq(documents.spaceId, input.spaceId),
              fields.parentId === null
                ? isNull(documents.parentId)
                : eq(documents.parentId, fields.parentId),
            ),
          )
          .orderBy(desc(documents.position), desc(documents.id))
          .limit(1);
        position = rankBetween(last?.position ?? null, null);
      }
      const [d] = await ctx.tx
        .insert(documents)
        .values({
          ...fields,
          position,
          organizationId: ctx.organizationId,
          id: randomUUID(),
          spaceId: input.spaceId,
          kind: file ? "file" : "page",
          body,
          template: "template" in input && !file ? input.template : false,
          updatedAt: now,
        })
        .returning();
      return saveRevision(d!, ctx, { file, revisionMode: "checkpoint" });
    }
    actions.register("documents", {
      name: "documents.link.list",
      description: "List readable business records for document links",
      permission: "documents:read",
      mutation: false,
      riskTier: "read",
      agentInvocable: false,
      input: z.strictObject({
        kind: z.enum(["company", "project", "ticket"]),
        after: z.string().optional(),
        limit: z.number().int().min(1).max(100).default(100),
      }),
      output: z.array(z.object({ id: z.string(), label: z.string() })),
      authorize: async (_i, c) => {
        await member(c);
      },
      handler: async (i, c) => {
        const page = { limit: i.limit, ...(i.after ? { after: i.after } : {}) };
        if (i.kind === "company") {
          if (
            !actions.plugins.get("workspace") ||
            !c.permissions.includes("customer:read")
          )
            return [];
          return z
            .array(WorkspaceCompany)
            .parse(await actions.invoke("workspace.company.list", page, c))
            .map((r) => ({ id: r.id, label: r.name }));
        }
        const project = i.kind === "project",
          module = project ? "projects" : "support",
          permission = project ? "project:read" : "support:read";
        if (
          !actions.plugins.get(module) ||
          !c.permissions.includes(permission) ||
          !(await isAppEnabled(c.tx, c.organizationId, module))
        )
          return [];
        const rows = await actions.invoke(
          project ? "projects.project.list" : "support.ticket.list",
          page,
          c,
        );
        return project
          ? z
              .array(ProjectRecord)
              .parse(rows)
              .map((r) => ({ id: r.id, label: r.name }))
          : z
              .array(TicketRecord)
              .parse(rows)
              .map((r) => ({ id: r.id, label: r.subject }));
      },
    });
    actions.register("documents", {
      name: "documents.space.access",
      description: "Read effective access for this space",
      permission: "documents:read",
      mutation: false,
      riskTier: "read",
      input: DocumentId,
      output: z.object({ write: z.boolean(), manage: z.boolean() }),
      authorize: async (i, c) => {
        await space(i.id, c);
      },
      handler: async (i, c) => {
        const s = await space(i.id, c);
        let write = true;
        try {
          await space(i.id, c, true);
        } catch (e) {
          if (!(e instanceof ActionError) || e.code !== "FORBIDDEN") throw e;
          write = false;
        }
        return {
          write,
          manage: write && c.actor.kind === "user" && s.ownerId === c.actor.id,
        };
      },
    });
    actions.register("documents", {
      name: "documents.space.create",
      description: "Create a shared or private space",
      permission: "documents:write",
      mutation: true,
      riskTier: "internal_write",
      agentInvocable: true,
      managedAgentCallable: false,
      input: CreateDocumentSpace,
      output: DocumentSpace,
      authorize: async (_i, ctx) => {
        if ((await member(ctx)).role === "viewer")
          throw new ActionError("FORBIDDEN", "Read-only membership");
      },
      handler: async (input, ctx) => {
        const [s] = await ctx.tx
          .insert(spaces)
          .values({
            ...input,
            id: randomUUID(),
            organizationId: ctx.organizationId,
            ownerId: ctx.actor.id,
          })
          .returning();
        await publish("documents.space.changed", s!.id, ctx);
        return DocumentSpace.parse(s);
      },
    });
    actions.register("documents", {
      name: "documents.space.list",
      description: "List accessible spaces",
      permission: "documents:read",
      mutation: false,
      riskTier: "read",
      agentInvocable: false,
      input: z.strictObject({
        after: z.string().optional(),
        limit: z.number().int().min(1).max(100).default(100),
      }),
      output: z.array(DocumentSpace),
      authorize: async (_i, ctx) => {
        await member(ctx);
      },
      handler: async (input, ctx) =>
        ctx.tx
          .select({
            id: spaces.id,
            organizationId: spaces.organizationId,
            name: spaces.name,
            visibility: spaces.visibility,
            ownerId: spaces.ownerId,
            version: spaces.version,
          })
          .from(spaces)
          .where(
            and(
              eq(spaces.organizationId, ctx.organizationId),
              input.after ? gt(spaces.id, input.after) : undefined,
              or(
                eq(spaces.visibility, "workspace"),
                eq(spaces.ownerId, ctx.actor.id),
                sql`exists (select 1 from ${grants} where ${grants.organizationId} = ${spaces.organizationId} and ${grants.spaceId} = ${spaces.id} and ${grants.userId} = ${ctx.actor.id})`,
              ),
            ),
          )
          .orderBy(spaces.id)
          .limit(input.limit),
    });
    actions.register("documents", {
      name: "documents.space.members",
      description: "List explicit space grants",
      permission: "documents:read",
      mutation: false,
      riskTier: "read",
      agentInvocable: false,
      input: DocumentId,
      output: z.array(
        z.object({ userId: z.string(), role: z.enum(["viewer", "editor"]) }),
      ),
      authorize: async (input, ctx) => {
        await space(input.id, ctx, false, true);
      },
      handler: async (input, ctx) =>
        ctx.tx
          .select({ userId: grants.userId, role: grants.role })
          .from(grants)
          .where(
            and(
              eq(grants.organizationId, ctx.organizationId),
              eq(grants.spaceId, input.id),
            ),
          ),
    });
    actions.register("documents", {
      name: "documents.space.share",
      description:
        "Grant or revoke a private space member with an expected space version",
      permission: "documents:write",
      mutation: true,
      riskTier: "admin",
      governanceCategories: ["compliance"],
      input: DocumentId.extend({
        userId: z.string(),
        role: z.enum(["viewer", "editor"]).nullable(),
        expectedVersion: z.number().int().positive(),
      }),
      output: DocumentSpace,
      authorize: async (input, ctx) => {
        await space(input.id, ctx, true, true);
      },
      handler: async (input, ctx) => {
        const s = await space(input.id, ctx, true, true);
        if (s.visibility !== "private")
          throw new ActionError(
            "INVALID_INPUT",
            "Workspace spaces already follow workspace roles",
          );
        if (input.userId === s.ownerId)
          throw new ActionError(
            "INVALID_INPUT",
            "The space owner already has access",
          );
        if (
          input.role &&
          !(await isWorkspaceMember(ctx.tx, ctx.organizationId, input.userId))
        )
          throw new ActionError(
            "INVALID_INPUT",
            "Choose a current workspace member",
          );
        const [updated] = await ctx.tx
          .update(spaces)
          .set({ version: input.expectedVersion + 1 })
          .where(
            and(
              eq(spaces.organizationId, ctx.organizationId),
              eq(spaces.id, input.id),
              eq(spaces.version, input.expectedVersion),
            ),
          )
          .returning();
        if (!updated)
          throw new ActionError("CONFLICT", "Sharing changed; refresh");
        if (input.role)
          await ctx.tx
            .insert(grants)
            .values({
              organizationId: ctx.organizationId,
              spaceId: input.id,
              userId: input.userId,
              role: input.role,
            })
            .onConflictDoUpdate({
              target: [grants.organizationId, grants.spaceId, grants.userId],
              set: { role: input.role },
            });
        else
          await ctx.tx
            .delete(grants)
            .where(
              and(
                eq(grants.organizationId, ctx.organizationId),
                eq(grants.spaceId, input.id),
                eq(grants.userId, input.userId),
              ),
            );
        await publish("documents.space.changed", input.id, ctx);
        return DocumentSpace.parse(updated);
      },
    });
    actions.register("documents", {
      name: "documents.document.create",
      description: "Create a page and its first revision",
      permission: "documents:write",
      mutation: true,
      riskTier: "internal_write",
      agentInvocable: true,
      input: CreateDocument,
      output: DocumentRecord,
      touches: documentTouches,
      authorize: async (i, c) => {
        await space(i.spaceId, c, true);
      },
      handler: create,
    });
    actions.register("documents", {
      name: "documents.file.create",
      description: "Upload a file of at most 5 MiB",
      permission: "documents:write",
      mutation: true,
      riskTier: "internal_write",
      input: CreateDocumentFile,
      output: DocumentRecord,
      touches: documentTouches,
      authorize: async (i, c) => {
        await member(c);
        await space(i.spaceId, c, true);
      },
      handler: create,
    });
    actions.register("documents", {
      name: "documents.document.get",
      description: "Read the current page or file metadata",
      permission: "documents:read",
      mutation: false,
      riskTier: "read",
      input: DocumentId,
      output: DocumentRecord.extend({ body: z.string() }),
      authorize: access(),
      handler: async (i, c) => document(i.id, c),
    });
    actions.register("documents", {
      name: "documents.document.list",
      description:
        "List or search documents by ID, optionally filtered by space; omit spaceId to list across all accessible spaces.",
      permission: "documents:read",
      mutation: false,
      riskTier: "read",
      agent: { defaults: { limit: 20 } },
      input: ListDocuments,
      output: z.array(DocumentRecord),
      authorize: async (i, c) => {
        if (i.spaceId) {
          await space(i.spaceId, c);
          return;
        }
        if (c.actor.kind === "agent") {
          throw new ActionError(
            "FORBIDDEN",
            "Managed agents must list one granted space",
          );
        }
        await member(c);
      },
      handler: async (i, c) => {
        const query = i.query.replace(/[\\%_]/g, "\\$&");
        const filters = and(
          eq(documents.organizationId, c.organizationId),
          i.spaceId ? eq(documents.spaceId, i.spaceId) : undefined,
          c.actor.kind === "agent" ? eq(documents.kind, "page") : undefined,
          i.after ? gt(documents.id, i.after) : undefined,
          i.folder !== undefined ? eq(documents.folder, i.folder) : undefined,
          query
            ? or(
                ilike(documents.title, `%${query}%`),
                ilike(documents.body, `%${query}%`),
              )
            : undefined,
        );
        if (i.spaceId) {
          return (
            await c.tx
              .select()
              .from(documents)
              .where(filters)
              .orderBy(documents.id)
              .limit(i.limit)
          ).map((d) => DocumentRecord.parse(d));
        }
        return (
          await c.tx
            .select({ document: documents })
            .from(documents)
            .innerJoin(
              spaces,
              and(
                eq(spaces.organizationId, documents.organizationId),
                eq(spaces.id, documents.spaceId),
              ),
            )
            .where(and(filters, readableSpace(c.actor.id)))
            .orderBy(documents.id)
            .limit(i.limit)
        ).map(({ document: d }) => DocumentRecord.parse(d));
      },
    });
    actions.register("documents", {
      name: "documents.template.list",
      description:
        "List template pages in an accessible space for New from template",
      permission: "documents:read",
      mutation: false,
      riskTier: "read",
      agentInvocable: false,
      input: ListDocumentTemplates,
      output: z.array(DocumentRecord),
      authorize: async (i, c) => {
        await member(c);
        await space(i.spaceId, c);
      },
      handler: async (i, c) =>
        (
          await c.tx
            .select()
            .from(documents)
            .where(
              and(
                eq(documents.organizationId, c.organizationId),
                eq(documents.spaceId, i.spaceId),
                eq(documents.template, true),
                eq(documents.kind, "page"),
                i.after ? gt(documents.id, i.after) : undefined,
              ),
            )
            .orderBy(documents.id)
            .limit(i.limit)
        ).map((d) => DocumentRecord.parse(d)),
    });
    actions.register("documents", {
      name: "documents.document.update",
      description: "Save page content or file metadata as a new revision",
      permission: "documents:write",
      mutation: true,
      riskTier: "internal_write",
      input: UpdateDocument,
      output: DocumentRecord,
      touches: documentTouches,
      authorize: access(true),
      handler: async (i, c) => {
        const old = await document(i.id, c, true);
        if (old.kind === "file" && i.body)
          throw new ActionError(
            "INVALID_INPUT",
            "File metadata cannot contain page text",
          );
        if (old.kind === "file" && i.template)
          throw new ActionError("INVALID_INPUT", "Only pages can be templates");
        if (i.cover !== undefined) validateCover(i.cover);
        if (i.parentId !== undefined && i.parentId !== null)
          await validateParent(i.parentId, old.spaceId, i.id, c);
        const previous =
          old.kind === "file" ? await revision(old.id, old.version, c) : null;
        await links(i, c);
        const [d] = await c.tx
          .update(documents)
          .set({
            ...(i.title !== undefined ? { title: i.title } : {}),
            ...(i.folder !== undefined ? { folder: i.folder } : {}),
            ...(i.companyId !== undefined ? { companyId: i.companyId } : {}),
            ...(i.projectId !== undefined ? { projectId: i.projectId } : {}),
            ...(i.ticketId !== undefined ? { ticketId: i.ticketId } : {}),
            ...(i.parentId !== undefined ? { parentId: i.parentId } : {}),
            ...(i.position !== undefined ? { position: i.position } : {}),
            ...(i.icon !== undefined ? { icon: i.icon } : {}),
            ...(i.cover !== undefined ? { cover: i.cover } : {}),
            ...(i.template !== undefined ? { template: i.template } : {}),
            ...(i.body !== undefined ? { body: i.body } : {}),
            version: i.expectedVersion + 1,
            updatedAt: new Date().toISOString(),
          })
          .where(
            and(
              eq(documents.organizationId, c.organizationId),
              eq(documents.id, i.id),
              eq(documents.version, i.expectedVersion),
            ),
          )
          .returning();
        if (!d)
          throw new ActionError(
            "CONFLICT",
            "Document changed; reopen it before saving",
          );
        const mode =
          old.kind === "page" && i.revisionMode === "auto"
            ? "auto"
            : "checkpoint";
        return saveRevision(d, c, {
          ...(previous?.fileName != null && previous.data != null
            ? { file: { fileName: previous.fileName, data: previous.data } }
            : {}),
          revisionMode: mode,
        });
      },
    });
    actions.register("documents", {
      name: "documents.document.move",
      description:
        "Move a document within its space page tree and update its sibling position",
      permission: "documents:write",
      mutation: true,
      riskTier: "internal_write",
      agentInvocable: false,
      input: MoveDocument,
      output: DocumentRecord,
      touches: documentTouches,
      authorize: access(true),
      handler: async (i, c) => {
        if (i.afterId === i.id || i.beforeId === i.id)
          throw new ActionError(
            "INVALID_INPUT",
            "A document cannot be positioned relative to itself",
          );
        if (i.afterId !== undefined && i.afterId === i.beforeId)
          throw new ActionError(
            "INVALID_INPUT",
            "afterId and beforeId must refer to distinct siblings",
          );
        const [old] = await c.tx
          .select()
          .from(documents)
          .where(
            and(
              eq(documents.organizationId, c.organizationId),
              eq(documents.id, i.id),
            ),
          )
          .for("update");
        if (!old) throw new ActionError("NOT_FOUND", "Document is unavailable");
        await space(old.spaceId, c, true);
        if (old.version !== i.expectedVersion)
          throw new ActionError(
            "CONFLICT",
            "Document changed; reopen it before moving",
          );
        if (i.parentId !== null)
          await validateParent(i.parentId, old.spaceId, i.id, c);

        let nextPosition: string;
        if (i.position !== undefined) {
          nextPosition = i.position;
        } else {
          const siblings = await c.tx
            .select()
            .from(documents)
            .where(
              and(
                eq(documents.organizationId, c.organizationId),
                eq(documents.spaceId, old.spaceId),
                i.parentId === null
                  ? isNull(documents.parentId)
                  : eq(documents.parentId, i.parentId),
                ne(documents.id, i.id),
              ),
            )
            .orderBy(asc(documents.position), asc(documents.id))
            .for("update");

          let afterRow: (typeof siblings)[number] | null = null;
          let beforeRow: (typeof siblings)[number] | null = null;

          if (i.afterId !== undefined && i.beforeId !== undefined) {
            const afterIndex = siblings.findIndex((s) => s.id === i.afterId);
            const beforeIndex = siblings.findIndex((s) => s.id === i.beforeId);
            if (afterIndex === -1 || beforeIndex === -1)
              throw new ActionError(
                "INVALID_INPUT",
                "Sibling anchor is unavailable",
              );
            if (afterIndex >= beforeIndex)
              throw new ActionError(
                "INVALID_INPUT",
                "Sibling anchors are out of order",
              );
            afterRow = siblings[afterIndex]!;
            beforeRow = siblings[beforeIndex]!;
          } else if (i.afterId !== undefined) {
            const afterIndex = siblings.findIndex((s) => s.id === i.afterId);
            if (afterIndex === -1)
              throw new ActionError(
                "INVALID_INPUT",
                "Sibling anchor is unavailable",
              );
            afterRow = siblings[afterIndex]!;
            beforeRow = siblings[afterIndex + 1] ?? null;
          } else if (i.beforeId !== undefined) {
            const beforeIndex = siblings.findIndex((s) => s.id === i.beforeId);
            if (beforeIndex === -1)
              throw new ActionError(
                "INVALID_INPUT",
                "Sibling anchor is unavailable",
              );
            afterRow = siblings[beforeIndex - 1] ?? null;
            beforeRow = siblings[beforeIndex]!;
          } else {
            afterRow = siblings.at(-1) ?? null;
          }

          let afterPos = afterRow?.position ?? null;
          let beforePos = beforeRow?.position ?? null;
          try {
            nextPosition = rankBetween(afterPos, beforePos);
          } catch {
            let cursor: string | null = null;
            for (const sibling of siblings) {
              const reindexed: string =
                cursor === null ? "a0" : rankBetween(cursor, null);
              cursor = reindexed;
              if (sibling.position !== reindexed) {
                await c.tx
                  .update(documents)
                  .set({ position: reindexed })
                  .where(
                    and(
                      eq(documents.organizationId, c.organizationId),
                      eq(documents.id, sibling.id),
                    ),
                  );
                sibling.position = reindexed;
              }
            }
            afterPos = afterRow?.position ?? null;
            beforePos = beforeRow?.position ?? null;
            nextPosition = rankBetween(afterPos, beforePos);
          }
        }

        const [updated] = await c.tx
          .update(documents)
          .set({
            parentId: i.parentId,
            position: nextPosition,
            version: i.expectedVersion + 1,
            updatedAt: new Date().toISOString(),
          })
          .where(
            and(
              eq(documents.organizationId, c.organizationId),
              eq(documents.id, i.id),
              eq(documents.version, i.expectedVersion),
            ),
          )
          .returning();
        if (!updated)
          throw new ActionError(
            "CONFLICT",
            "Document changed; reopen it before moving",
          );
        await publish("documents.document.changed", updated.id, c);
        return DocumentRecord.parse(updated);
      },
    });
    actions.register("documents", {
      name: "documents.file.update",
      description: "Replace a file, preserving earlier revisions",
      permission: "documents:write",
      mutation: true,
      riskTier: "internal_write",
      input: UpdateDocumentFile,
      output: DocumentRecord,
      touches: documentTouches,
      authorize: access(true),
      handler: async (i, c) => {
        const old = await document(i.id, c, true);
        if (old.kind !== "file")
          throw new ActionError("INVALID_INPUT", "This is a page");
        validateFile(i.file);
        const [d] = await c.tx
          .update(documents)
          .set({
            version: i.expectedVersion + 1,
            updatedAt: new Date().toISOString(),
          })
          .where(
            and(
              eq(documents.organizationId, c.organizationId),
              eq(documents.id, i.id),
              eq(documents.version, i.expectedVersion),
            ),
          )
          .returning();
        if (!d)
          throw new ActionError(
            "CONFLICT",
            "File changed; reopen it before saving",
          );
        return saveRevision(d, c, { file: i.file, revisionMode: "checkpoint" });
      },
    });
    actions.register("documents", {
      name: "documents.revision.list",
      description: "List revision metadata, newest first",
      permission: "documents:read",
      mutation: false,
      riskTier: "read",
      agentInvocable: false,
      input: DocumentId.extend({
        before: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(100).default(50),
      }),
      output: z.array(DocumentRevision.omit({ body: true })),
      authorize: async (i, c) => {
        await member(c);
        await access()(i, c);
      },
      handler: async (i, c) =>
        c.tx
          .select({
            documentId: revisions.documentId,
            version: revisions.version,
            title: revisions.title,
            fileName: revisions.fileName,
            revisionMode: revisions.revisionMode,
            createdAt: revisions.createdAt,
            updatedAt: revisions.updatedAt,
            author: revisions.author,
          })
          .from(revisions)
          .where(
            and(
              eq(revisions.organizationId, c.organizationId),
              eq(revisions.documentId, i.id),
              i.before ? lt(revisions.version, i.before) : undefined,
            ),
          )
          .orderBy(desc(revisions.version))
          .limit(i.limit),
    });
    actions.register("documents", {
      name: "documents.revision.get",
      description: "Read a page revision",
      permission: "documents:read",
      mutation: false,
      riskTier: "read",
      agentInvocable: false,
      input: RevisionId,
      output: DocumentRevision,
      authorize: async (i, c) => {
        await member(c);
        await access()(i, c);
      },
      handler: async (i, c) =>
        DocumentRevision.parse(await revision(i.id, i.version, c)),
    });
    actions.register("documents", {
      name: "documents.file.download",
      description:
        "Download a file revision after checking current space access",
      permission: "documents:read",
      mutation: false,
      riskTier: "read",
      agentInvocable: false,
      input: RevisionId,
      output: z.object({ fileName: z.string(), data: z.string() }),
      authorize: async (i, c) => {
        await member(c);
        await access()(i, c);
      },
      handler: async (i, c) => {
        const r = await revision(i.id, i.version, c);
        if (r.data === null || !r.fileName)
          throw new ActionError("INVALID_INPUT", "This revision is a page");
        return { fileName: r.fileName, data: r.data };
      },
    });
    actions.register("documents", {
      name: "documents.revision.restore",
      description:
        "Restore content as a new revision without erasing history or changing links",
      permission: "documents:write",
      mutation: true,
      riskTier: "internal_write",
      governanceCategories: ["destructive"],
      input: RevisionId.extend({
        expectedVersion: z.number().int().positive(),
      }),
      output: DocumentRecord,
      touches: documentTouches,
      authorize: access(true),
      handler: async (i, c) => {
        const r = await revision(i.id, i.version, c);
        const [d] = await c.tx
          .update(documents)
          .set({
            title: r.title,
            body: r.body,
            version: i.expectedVersion + 1,
            updatedAt: new Date().toISOString(),
          })
          .where(
            and(
              eq(documents.organizationId, c.organizationId),
              eq(documents.id, i.id),
              eq(documents.version, i.expectedVersion),
            ),
          )
          .returning();
        if (!d)
          throw new ActionError(
            "CONFLICT",
            "Document changed; reopen it before restoring",
          );
        return saveRevision(d, c, {
          ...(r.fileName !== null && r.data !== null
            ? { file: { fileName: r.fileName, data: r.data } }
            : {}),
          revisionMode: "checkpoint",
        });
      },
    });
  },
};
