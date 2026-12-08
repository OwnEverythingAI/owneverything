import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, lt, or } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  createNotifications,
  resolveNotifications,
  workspaceMemberNames,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import {
  CreateDocumentComment,
  DeleteDocumentComment,
  DocumentComment,
  DocumentCommentPage,
  DocumentCommentResult,
  DocumentId,
  DocumentMentionCandidates,
  DocumentThreadSummary,
  EditDocumentComment,
  ListDocumentComments,
  ResolveDocumentThread,
} from "@owneverything/contracts";
import {
  canRead,
  documentWithSpace,
  member,
} from "./access.ts";
import { DocumentCommentChanged } from "./index.ts";
import {
  comments,
  grants,
  spaces,
  threads,
} from "./schema.ts";

/** Replies per thread, including the opening comment. */
export const MAX_THREAD_COMMENTS = 200;
/** Members returned to the mention picker. */
const MAX_CANDIDATES = 500;

type Change = "created" | "edited" | "deleted" | "resolved" | "reopened";

export function registerComments({
  actions,
  bus,
}: Pick<Parameters<ServerPlugin["install"]>[0], "actions" | "bus">) {
  async function publish(
    c: ActionContext,
    change: Change,
    thread: typeof threads.$inferSelect,
    comment?: typeof comments.$inferSelect,
  ) {
    // Identifiers and versions only: comment text never enters events.
    await bus.publish(
      {
        id: randomUUID(),
        type: "documents.comment.changed",
        aggregateId: comment?.id ?? thread.id,
        organizationId: c.organizationId,
        actor: c.actor,
        occurredAt: new Date().toISOString(),
        payload: DocumentCommentChanged.payload.parse({
          documentId: thread.documentId,
          threadId: thread.id,
          commentId: comment?.id ?? null,
          commentVersion: comment?.version ?? null,
          threadVersion: thread.version,
          status: thread.status,
          change,
        }),
      },
      { tx: c.tx },
    );
  }
  async function loadThread(id: string, c: ActionContext, lock = false) {
    const query = c.tx
      .select()
      .from(threads)
      .where(and(eq(threads.organizationId, c.organizationId), eq(threads.id, id)));
    const [row] = await (lock ? query.for("update") : query);
    if (!row) throw new ActionError("NOT_FOUND", "Comment thread is unavailable");
    return row;
  }
  async function loadComment(id: string, c: ActionContext, lock = false) {
    const query = c.tx
      .select()
      .from(comments)
      .where(and(eq(comments.organizationId, c.organizationId), eq(comments.id, id)));
    const [row] = await (lock ? query.for("update") : query);
    if (!row) throw new ActionError("NOT_FOUND", "Comment is unavailable");
    return row;
  }
  /** Comment writes need current write access to the document's space (ADR 0011). */
  async function writable(documentId: string, c: ActionContext) {
    await member(c);
    return documentWithSpace(documentId, c, true);
  }
  async function ownComment(id: string, c: ActionContext, lock = false) {
    const row = await loadComment(id, c, lock);
    await writable(row.documentId, c);
    if (row.authorId !== c.actor.id)
      throw new ActionError("FORBIDDEN", "Only the comment's author can change it");
    if (row.deletedAt)
      throw new ActionError("INVALID_INPUT", "This comment was deleted");
    return row;
  }
  async function mentioned(
    ids: string[],
    c: ActionContext,
    s: typeof spaces.$inferSelect,
  ) {
    const unique = [...new Set(ids)];
    const people = new Map(
      (await workspaceMemberNames(c.tx, c.organizationId, unique)).map((p) => [
        p.id,
        p,
      ]),
    );
    const result: { id: string; name: string }[] = [];
    for (const id of unique) {
      const person = people.get(id);
      // Mentions never widen access: everyone mentioned must already read the page.
      if (!person || !(await canRead(c.tx, c.organizationId, s, id)))
        throw new ActionError(
          "INVALID_INPUT",
          "Mention only members who can read this document",
        );
      result.push({ id: person.id, name: person.name });
    }
    return result;
  }
  const summary = (t: typeof threads.$inferSelect) => DocumentThreadSummary.parse(t);

  actions.register("documents", {
    name: "documents.comment.list",
    description:
      "List a document's comment threads, newest activity first, with their comments and tombstones",
    permission: "documents:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ListDocumentComments,
    output: DocumentCommentPage,
    authorize: async (i, c) => {
      await member(c);
      await documentWithSpace(i.documentId, c);
    },
    handler: async (i, c) => {
      const cursor = i.before ? await loadThread(i.before, c) : null;
      if (cursor && cursor.documentId !== i.documentId)
        throw new ActionError("INVALID_INPUT", "Thread cursor is unavailable");
      const rows = await c.tx
        .select()
        .from(threads)
        .where(
          and(
            eq(threads.organizationId, c.organizationId),
            eq(threads.documentId, i.documentId),
            i.status === "all" ? undefined : eq(threads.status, i.status),
            cursor
              ? or(
                  lt(threads.lastActivityAt, cursor.lastActivityAt),
                  and(
                    eq(threads.lastActivityAt, cursor.lastActivityAt),
                    lt(threads.id, cursor.id),
                  ),
                )
              : undefined,
          ),
        )
        .orderBy(desc(threads.lastActivityAt), desc(threads.id))
        .limit(i.limit + 1);
      const page = rows.slice(0, i.limit);
      const body = page.length
        ? await c.tx
            .select()
            .from(comments)
            .where(
              and(
                eq(comments.organizationId, c.organizationId),
                inArray(
                  comments.threadId,
                  page.map((t) => t.id),
                ),
              ),
            )
            .orderBy(asc(comments.createdAt), asc(comments.id))
        : [];
      return {
        threads: page.map((t) => ({
          ...summary(t),
          comments: body
            .filter((comment) => comment.threadId === t.id)
            .map((comment) => DocumentComment.parse(comment)),
        })),
        nextCursor: rows.length > i.limit ? page.at(-1)!.id : null,
        viewerId: c.actor.id,
      };
    },
  });

  actions.register("documents", {
    name: "documents.comment.mentionable",
    description:
      "List current members who can read a document, for mentioning in a comment",
    permission: "documents:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: DocumentId,
    output: DocumentMentionCandidates,
    authorize: async (i, c) => {
      await member(c);
      await documentWithSpace(i.id, c);
    },
    handler: async (i, c) => {
      const { space: s } = await documentWithSpace(i.id, c);
      if (s.visibility === "workspace")
        return (await workspaceMemberNames(c.tx, c.organizationId)).slice(
          0,
          MAX_CANDIDATES,
        );
      const granted = await c.tx
        .select({ userId: grants.userId })
        .from(grants)
        .where(and(eq(grants.organizationId, c.organizationId), eq(grants.spaceId, s.id)));
      return (
        await workspaceMemberNames(c.tx, c.organizationId, [
          s.ownerId,
          ...granted.map((g) => g.userId),
        ])
      ).slice(0, MAX_CANDIDATES);
    },
  });

  actions.register("documents", {
    name: "documents.comment.create",
    description:
      "Start a comment thread on a document or reply to one; mentions notify members who can read it",
    permission: "documents:write",
    mutation: true,
    riskTier: "internal_write",
    input: CreateDocumentComment,
    output: DocumentCommentResult,
    touches: (_, r) => [{ module: "documents", type: "document", id: r.comment.documentId }],
    authorize: async (i, c) => {
      const { space: s } = await writable(i.documentId, c);
      if (i.threadId) {
        const t = await loadThread(i.threadId, c);
        if (t.documentId !== i.documentId)
          throw new ActionError("NOT_FOUND", "Comment thread is unavailable");
      }
      await mentioned(i.mentionIds, c, s);
    },
    handler: async (i, c) => {
      const { space: s, document: doc } = await writable(i.documentId, c);
      if (
        i.threadId &&
        (i.anchorQuote != null ||
          i.anchorPrefix != null ||
          i.anchorSuffix != null)
      )
        throw new ActionError(
          "INVALID_INPUT",
          "Replies to an existing thread cannot set an inline anchor",
        );
      if ((i.anchorPrefix != null || i.anchorSuffix != null) && !i.anchorQuote)
        throw new ActionError(
          "INVALID_INPUT",
          "Anchor prefix and suffix require a quoted passage",
        );
      const people = await mentioned(i.mentionIds, c, s);
      const now = new Date().toISOString();
      let thread: typeof threads.$inferSelect;
      if (i.threadId) {
        const current = await loadThread(i.threadId, c, true);
        if (current.documentId !== i.documentId)
          throw new ActionError("NOT_FOUND", "Comment thread is unavailable");
        if (current.commentCount >= MAX_THREAD_COMMENTS)
          throw new ActionError(
            "INVALID_INPUT",
            `A thread holds at most ${MAX_THREAD_COMMENTS} comments; start a new thread`,
          );
        // A reply reopens a resolved thread: the conversation is active again.
        [thread] = (await c.tx
          .update(threads)
          .set({
            version: current.version + 1,
            lastActivityAt: now,
            commentCount: current.commentCount + 1,
            status: "open",
            resolvedBy: null,
            resolvedAt: null,
          })
          .where(and(eq(threads.organizationId, c.organizationId), eq(threads.id, current.id)))
          .returning()) as [typeof threads.$inferSelect];
      } else {
        [thread] = (await c.tx
          .insert(threads)
          .values({
            organizationId: c.organizationId,
            id: randomUUID(),
            documentId: i.documentId,
            status: "open",
            createdBy: c.actor.id,
            createdAt: now,
            lastActivityAt: now,
            anchorQuote: i.anchorQuote ?? null,
            anchorPrefix: i.anchorPrefix ?? null,
            anchorSuffix: i.anchorSuffix ?? null,
            commentCount: 1,
          })
          .returning()) as [typeof threads.$inferSelect];
      }
      const [author] = await workspaceMemberNames(c.tx, c.organizationId, [c.actor.id]);
      const [comment] = await c.tx
        .insert(comments)
        .values({
          organizationId: c.organizationId,
          id: randomUUID(),
          threadId: thread.id,
          documentId: i.documentId,
          authorId: c.actor.id,
          authorName: author?.name ?? "Workspace member",
          body: i.body,
          mentions: people,
          createdAt: now,
        })
        .returning();
      const recipients = people.filter((p) => p.id !== c.actor.id);
      // The unified Home inbox (ADR 0054) gets a pointer, never the comment text.
      if (recipients.length)
        await createNotifications(actions, c, {
          source: "documents",
          kind: "comment-mention",
          recipientIds: recipients.map((p) => p.id),
          title: `${clip(comment!.authorName, 60)} mentioned you in a comment`,
          summary: clip(doc.title, 280),
          record: { module: "documents", type: "document", id: i.documentId },
          dedupKey: `comment:${comment!.id}`,
        });
      await publish(c, "created", thread, comment);
      return {
        comment: DocumentComment.parse(comment),
        thread: summary(thread),
      };
    },
  });

  actions.register("documents", {
    name: "documents.comment.edit",
    description:
      "Edit your own comment with its expected version; mentions and notifications are unchanged",
    permission: "documents:write",
    mutation: true,
    riskTier: "internal_write",
    input: EditDocumentComment,
    output: DocumentComment,
    touches: (_, c) => [{ module: "documents", type: "document", id: c.documentId }],
    authorize: async (i, c) => {
      await ownComment(i.id, c);
    },
    handler: async (i, c) => {
      const row = await ownComment(i.id, c, true);
      if (row.version !== i.expectedVersion)
        throw new ActionError("CONFLICT", "Comment changed; refresh before editing");
      const [updated] = await c.tx
        .update(comments)
        .set({
          body: i.body,
          editedAt: new Date().toISOString(),
          version: row.version + 1,
        })
        .where(and(eq(comments.organizationId, c.organizationId), eq(comments.id, row.id)))
        .returning();
      await publish(c, "edited", await loadThread(row.threadId, c), updated);
      return DocumentComment.parse(updated);
    },
  });

  actions.register("documents", {
    name: "documents.comment.delete",
    description:
      "Delete your own comment, leaving a tombstone; replies stay and its mentions are acknowledged",
    permission: "documents:write",
    mutation: true,
    riskTier: "internal_write",
    input: DeleteDocumentComment,
    output: DocumentComment,
    touches: (_, c) => [{ module: "documents", type: "document", id: c.documentId }],
    authorize: async (i, c) => {
      await ownComment(i.id, c);
    },
    handler: async (i, c) => {
      const row = await ownComment(i.id, c, true);
      if (row.version !== i.expectedVersion)
        throw new ActionError("CONFLICT", "Comment changed; refresh before deleting");
      const now = new Date().toISOString();
      const [updated] = await c.tx
        .update(comments)
        .set({ body: "", mentions: [], deletedAt: now, version: row.version + 1 })
        .where(and(eq(comments.organizationId, c.organizationId), eq(comments.id, row.id)))
        .returning();
      await resolveNotifications(actions, c, {
        source: "documents",
        dedupKeys: [`comment:${row.id}`],
      });
      await publish(c, "deleted", await loadThread(row.threadId, c), updated);
      return DocumentComment.parse(updated);
    },
  });

  actions.register("documents", {
    name: "documents.thread.resolve",
    description:
      "Resolve or reopen a comment thread with its expected version; anyone who can edit the document may do this",
    permission: "documents:write",
    mutation: true,
    riskTier: "internal_write",
    input: ResolveDocumentThread,
    output: DocumentThreadSummary,
    touches: (_, t) => [{ module: "documents", type: "document", id: t.documentId }],
    authorize: async (i, c) => {
      await writable((await loadThread(i.id, c)).documentId, c);
    },
    handler: async (i, c) => {
      const current = await loadThread(i.id, c, true);
      await writable(current.documentId, c);
      if (current.version !== i.expectedVersion)
        throw new ActionError("CONFLICT", "Thread changed; refresh before resolving");
      const status = i.resolved ? "resolved" : "open";
      // Asking for the current state changes nothing and publishes nothing.
      if (current.status === status) return summary(current);
      const [updated] = await c.tx
        .update(threads)
        .set({
          status,
          resolvedBy: i.resolved ? c.actor.id : null,
          resolvedAt: i.resolved ? new Date().toISOString() : null,
          version: current.version + 1,
        })
        .where(and(eq(threads.organizationId, c.organizationId), eq(threads.id, current.id)))
        .returning();
      await publish(c, i.resolved ? "resolved" : "reopened", updated!);
      return summary(updated!);
    },
  });
}

/** Shortens display text for a single-line notification. */
function clip(value: string, max: number) {
  const line =
    value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() || "Untitled";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
