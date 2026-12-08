import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  DocumentBacklinkPage,
  DocumentComment,
  DocumentCommentPage,
  DocumentCommentResult,
  DocumentMentionCandidates,
  DocumentRecord,
  DocumentSpace,
  DocumentThreadSummary,
} from "@owneverything/contracts";
import { coreSchema } from "@owneverything/core";
import { serverPlugin as documents } from "@owneverything/mod-documents/server";
import { extractReferences } from "@owneverything/mod-documents/references";
import { applyTemplate } from "@owneverything/mod-documents/templates";
import {
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  skipWithoutDatabase,
  type Platform,
} from "@owneverything/testing";

const task = "0c4b1a2e-5c63-4e1a-9b31-2f7d7f0c2a11";
const taskLink = (id = task) =>
  `/projects?recordModule=projects&recordType=task&recordId=${id}`;

test("reference extraction reads workspace record links and ignores code and other links", () => {
  const doc = randomUUID();
  const other = randomUUID();
  const found = extractReferences(
    [
      `See [the task](${taskLink(task.toUpperCase())}) and [again](${taskLink()}).`,
      `Ticket: [T](https://example.test/support?recordModule=support&recordType=ticket&recordId=${other}).`,
      `Deal: <http://127.0.0.1:3000/crm?recordModule=crm&recordType=deal&recordId=${other}>`,
      `Page: [brief](/documents?documentId=${other}) and [self](/documents?documentId=${doc}).`,
      `Identifier: [ONB-12](/projects?recordModule=projects&recordType=task&recordId=ONB-12)`,
      "`[code](/projects?recordModule=projects&recordType=task&recordId=code-span)`",
      "```\n[block](/projects?recordModule=projects&recordType=task&recordId=code-block)\n```",
      "[mail](mailto:someone@example.test) [ext](https://example.test/page) [bad](/x?recordModule=../x&recordType=task&recordId=1)",
      "[proto](//example.test/projects?recordModule=projects&recordType=task&recordId=nope)",
    ].join("\n\n"),
    doc,
  );
  assert.deepEqual(found, [
    { module: "projects", type: "task", id: task },
    { module: "support", type: "ticket", id: other },
    { module: "crm", type: "deal", id: other },
    { module: "documents", type: "document", id: other },
    { module: "projects", type: "task", id: "ONB-12" },
  ]);
});

test("template placeholders are substituted once and unknown ones are kept", () => {
  assert.equal(
    applyTemplate("# {{title}}\n{{ date }} by {{author}} {{other}} {{title}}", {
      title: "Weekly {{date}}",
      date: "2026-10-31",
      author: "Alex",
    }),
    "# Weekly {{date}}\n2026-10-31 by Alex {{other}} Weekly {{date}}",
  );
});

async function setup() {
  const fixture = await createTestPlatform({ plugins: [documents] });
  const { platform, organizationId } = fixture;
  const owner = await createMember(platform, organizationId, "owner", { name: "Owner Person" });
  const editor = await createMember(platform, organizationId, "editor", { name: "Editor Person" });
  const viewer = await createMember(platform, organizationId, "viewer", { name: "Viewer Person" });
  const outsider = await createMember(platform, organizationId, "editor", { name: "Outsider Person" });
  const run = call(platform, owner.principal);
  const shared = DocumentSpace.parse(
    await run("documents.space.create", { name: "Shared", visibility: "workspace" }),
  );
  let secret = DocumentSpace.parse(
    await run("documents.space.create", { name: "Secret", visibility: "private" }),
  );
  secret = DocumentSpace.parse(
    await run("documents.space.share", {
      id: secret.id,
      userId: editor.userId,
      role: "editor",
      expectedVersion: secret.version,
    }),
  );
  const page = async (spaceId: string, title: string, body = "", as = run) =>
    DocumentRecord.parse(await as("documents.document.create", { spaceId, title, body }));
  return { ...fixture, owner, editor, viewer, outsider, run, shared, secret, page };
}

async function events(platform: Platform, organizationId: string, type: string) {
  return platform.db
    .select()
    .from(coreSchema.outbox)
    .where(
      and(eq(coreSchema.outbox.organizationId, organizationId), eq(coreSchema.outbox.type, type)),
    );
}

test(
  "comment threads enforce authorship, versions, tombstones and resolve/reopen with metadata-only events",
  skipWithoutDatabase(),
  async () => {
    const f = await setup();
    try {
      const doc = await f.page(f.shared.id, "Runbook", "Body");
      const asEditor = call(f.platform, f.editor.principal);
      const asViewer = call(f.platform, f.viewer.principal);
      const asOutsider = call(f.platform, f.outsider.principal);
      const key = randomUUID();
      const started = DocumentCommentResult.parse(
        await f.run(
          "documents.comment.create",
          { documentId: doc.id, body: "Private comment text about the runbook" },
          key,
        ),
      );
      // A lost response replays the receipt rather than adding a second comment.
      const replay = DocumentCommentResult.parse(
        await f.run(
          "documents.comment.create",
          { documentId: doc.id, body: "Private comment text about the runbook" },
          key,
        ),
      );
      assert.equal(replay.comment.id, started.comment.id);
      assert.equal(started.comment.authorName, "Owner Person");
      // Viewers can read but not comment; they cannot write to the space.
      await expectActionError(
        asViewer("documents.comment.create", { documentId: doc.id, body: "Hi" }),
        "FORBIDDEN",
      );
      const reply = DocumentCommentResult.parse(
        await asEditor("documents.comment.create", {
          documentId: doc.id,
          threadId: started.thread.id,
          body: "Editor reply",
        }),
      );
      assert.equal(reply.thread.version, 2);
      // Only the author may edit or delete.
      await expectActionError(
        asEditor("documents.comment.edit", {
          id: started.comment.id,
          expectedVersion: 1,
          body: "Hijacked",
        }),
        "FORBIDDEN",
      );
      await expectActionError(
        asEditor("documents.comment.delete", { id: started.comment.id, expectedVersion: 1 }),
        "FORBIDDEN",
      );
      const edited = DocumentComment.parse(
        await f.run("documents.comment.edit", {
          id: started.comment.id,
          expectedVersion: 1,
          body: "Edited text",
        }),
      );
      assert.equal(edited.version, 2);
      assert.ok(edited.editedAt);
      await expectActionError(
        f.run("documents.comment.edit", { id: started.comment.id, expectedVersion: 1, body: "Stale" }),
        "CONFLICT",
      );
      const deleted = DocumentComment.parse(
        await f.run("documents.comment.delete", { id: started.comment.id, expectedVersion: 2 }),
      );
      assert.equal(deleted.body, "");
      assert.ok(deleted.deletedAt);
      await expectActionError(
        f.run("documents.comment.edit", { id: started.comment.id, expectedVersion: 3, body: "Back" }),
        "INVALID_INPUT",
      );
      // Resolve and reopen need write access and the current thread version.
      await expectActionError(
        asViewer("documents.thread.resolve", {
          id: started.thread.id,
          expectedVersion: 2,
          resolved: true,
        }),
        "FORBIDDEN",
      );
      await expectActionError(
        asEditor("documents.thread.resolve", {
          id: started.thread.id,
          expectedVersion: 1,
          resolved: true,
        }),
        "CONFLICT",
      );
      const resolved = DocumentThreadSummary.parse(
        await asEditor("documents.thread.resolve", {
          id: started.thread.id,
          expectedVersion: 2,
          resolved: true,
        }),
      );
      assert.equal(resolved.status, "resolved");
      assert.equal(resolved.resolvedBy, f.editor.userId);
      const unchanged = DocumentThreadSummary.parse(
        await asEditor("documents.thread.resolve", {
          id: started.thread.id,
          expectedVersion: 3,
          resolved: true,
        }),
      );
      assert.equal(unchanged.version, 3);
      const reopened = DocumentThreadSummary.parse(
        await f.run("documents.thread.resolve", {
          id: started.thread.id,
          expectedVersion: 3,
          resolved: false,
        }),
      );
      assert.equal(reopened.status, "open");
      assert.equal(reopened.resolvedAt, null);
      // A reply to a resolved thread reopens it.
      await f.run("documents.thread.resolve", {
        id: started.thread.id,
        expectedVersion: 4,
        resolved: true,
      });
      const revived = DocumentCommentResult.parse(
        await asEditor("documents.comment.create", {
          documentId: doc.id,
          threadId: started.thread.id,
          body: "One more thing",
        }),
      );
      assert.equal(revived.thread.status, "open");
      // Readers see tombstones in order; replies stay attached.
      const page = DocumentCommentPage.parse(
        await asViewer("documents.comment.list", { documentId: doc.id }),
      );
      assert.equal(page.threads.length, 1);
      assert.deepEqual(
        page.threads[0]!.comments.map((c) => c.body),
        ["", "Editor reply", "One more thing"],
      );
      assert.equal(
        DocumentCommentPage.parse(
          await asViewer("documents.comment.list", { documentId: doc.id, status: "resolved" }),
        ).threads.length,
        0,
      );
      // Comments in a private space follow its grants exactly.
      const hidden = await f.page(f.secret.id, "Hidden");
      await f.run("documents.comment.create", { documentId: hidden.id, body: "Secret note" });
      await expectActionError(
        asOutsider("documents.comment.list", { documentId: hidden.id }),
        "NOT_FOUND",
      );
      await expectActionError(
        asOutsider("documents.comment.create", { documentId: hidden.id, body: "Let me in" }),
        "NOT_FOUND",
      );
      const changes = await events(f.platform, f.organizationId, "documents.comment.changed");
      assert.deepEqual(
        changes.map((e) => (e.payload as { change: string }).change).sort(),
        ["created", "created", "created", "created", "deleted", "edited", "reopened", "resolved", "resolved"].sort(),
      );
      for (const e of changes) {
        const text = JSON.stringify(e.payload);
        assert.doesNotMatch(text, /Private comment|Edited text|Editor reply|Secret note/);
      }
    } finally {
      await f.close();
    }
  },
);

test(
  "mentions list only readable members, deduplicate recipients, and reject members without access",
  skipWithoutDatabase(),
  async () => {
    const f = await setup();
    try {
      const doc = await f.page(f.secret.id, "Plan");
      const candidates = DocumentMentionCandidates.parse(
        await f.run("documents.comment.mentionable", { id: doc.id }),
      );
      assert.deepEqual(candidates.map((p) => p.id).sort(), [f.owner.userId, f.editor.userId].sort());
      // The outsider and the viewer cannot read the private space, so mentioning them fails.
      for (const person of [f.outsider, f.viewer])
        await expectActionError(
          f.run("documents.comment.create", {
            documentId: doc.id,
            body: "Look",
            mentionIds: [person.userId],
          }),
          "INVALID_INPUT",
          /can read this document/,
        );
      const key = randomUUID();
      const first = DocumentCommentResult.parse(
        await f.run(
          "documents.comment.create",
          {
            documentId: doc.id,
            body: "Please review",
            mentionIds: [f.editor.userId, f.editor.userId, f.owner.userId],
          },
          key,
        ),
      );
      await f.run(
        "documents.comment.create",
        {
          documentId: doc.id,
          body: "Please review",
          mentionIds: [f.editor.userId, f.editor.userId, f.owner.userId],
        },
        key,
      );
      assert.deepEqual(
        first.comment.mentions.map((p) => p.id).sort(),
        [f.owner.userId, f.editor.userId].sort(),
      );
      // Resolving and reopening a thread preserves its status.
      const thread = DocumentCommentPage.parse(
        await f.run("documents.comment.list", { documentId: doc.id }),
      ).threads[0]!;
      await f.run("documents.thread.resolve", {
        id: thread.id,
        expectedVersion: thread.version,
        resolved: true,
      });
      await f.run("documents.thread.resolve", {
        id: thread.id,
        expectedVersion: thread.version + 1,
        resolved: false,
      });
      await f.run("documents.comment.delete", { id: first.comment.id, expectedVersion: 1 });
    } finally {
      await f.close();
    }
  },
);

test(
  "backlinks are extracted on save, replaced on edit and filtered by current access",
  skipWithoutDatabase(),
  async () => {
    const f = await setup();
    try {
      const asOutsider = call(f.platform, f.outsider.principal);
      const backlinks = async (
        target: { module: string; type: string; ids: string[] },
        as = f.run,
      ) =>
        DocumentBacklinkPage.parse(await as("documents.backlink.list", { target }));
      const target = await f.page(f.shared.id, "Target page");
      const open = await f.page(
        f.shared.id,
        "Open notes",
        `Work on [the task](${taskLink()}) and [the target](/documents?documentId=${target.id}).`,
      );
      const hidden = await f.page(f.secret.id, "Hidden notes", `[task](${taskLink()})`);
      await f.page(f.shared.id, "Identifier notes", "[ONB-12](/projects?recordModule=projects&recordType=task&recordId=ONB-12)");
      const taskTarget = { module: "projects", type: "task", ids: [task] };
      assert.deepEqual(
        (await backlinks(taskTarget)).rows.map((r) => r.title).sort(),
        ["Hidden notes", "Open notes"],
      );
      // An unreadable document is omitted rather than shown as a stub.
      assert.deepEqual((await backlinks(taskTarget, asOutsider)).rows.map((r) => r.title), [
        "Open notes",
      ]);
      // Both addresses of one task can be asked for at once.
      assert.deepEqual(
        (
          await backlinks({ ...taskTarget, ids: [task, "ONB-12"] }, asOutsider)
        ).rows.map((r) => r.title).sort(),
        ["Identifier notes", "Open notes"],
      );
      assert.deepEqual(
        (await backlinks({ module: "documents", type: "document", ids: [target.id] })).rows.map(
          (r) => r.id,
        ),
        [open.id],
      );
      // Editing the page replaces its references.
      const edited = DocumentRecord.parse(
        await f.run("documents.document.update", {
          id: open.id,
          expectedVersion: open.version,
          title: open.title,
          body: "No more links",
        }),
      );
      assert.deepEqual((await backlinks(taskTarget, asOutsider)).rows, []);
      assert.deepEqual(
        (await backlinks({ module: "documents", type: "document", ids: [target.id] })).rows,
        [],
      );
      // Restoring an older revision restores its references.
      await f.run("documents.revision.restore", {
        id: open.id,
        version: 1,
        expectedVersion: edited.version,
      });
      assert.equal((await backlinks(taskTarget, asOutsider)).rows.length, 1);
      // Granting access later makes the private backlink visible.
      await f.run("documents.space.share", {
        id: f.secret.id,
        userId: f.outsider.userId,
        role: "viewer",
        expectedVersion: f.secret.version,
      });
      assert.equal((await backlinks(taskTarget, asOutsider)).rows.length, 2);
      // Pagination applies after access filtering.
      const first = DocumentBacklinkPage.parse(
        await f.run("documents.backlink.list", { target: taskTarget, limit: 1 }),
      );
      assert.equal(first.rows.length, 1);
      assert.ok(first.nextCursor);
      const next = DocumentBacklinkPage.parse(
        await f.run("documents.backlink.list", {
          target: taskTarget,
          limit: 1,
          after: first.nextCursor,
        }),
      );
      assert.deepEqual(
        [first.rows[0]!.id, next.rows[0]!.id].sort(),
        [hidden.id, open.id].sort(),
      );
      assert.equal(next.nextCursor, null);
    } finally {
      await f.close();
    }
  },
);

test(
  "templates are flagged pages that fill placeholders once when a page is created from them",
  skipWithoutDatabase(),
  async () => {
    const f = await setup();
    try {
      const asEditor = call(f.platform, f.editor.principal);
      const asOutsider = call(f.platform, f.outsider.principal);
      const template = DocumentRecord.parse(
        await f.run("documents.document.create", {
          spaceId: f.shared.id,
          title: "Meeting notes template",
          body: "# {{title}}\n\nDate: {{date}} · Author: {{author}} · Keep {{unknown}}",
          template: true,
        }),
      );
      assert.equal(template.template, true);
      const plain = await f.page(f.shared.id, "Ordinary page", "Body");
      const listed = z
        .array(DocumentRecord)
        .parse(await asEditor("documents.template.list", { spaceId: f.shared.id }));
      assert.deepEqual(listed.map((d) => d.id), [template.id]);
      const created = DocumentRecord.extend({ body: z.string() }).parse(
        await asEditor("documents.document.get", {
          id: DocumentRecord.parse(
            await asEditor("documents.document.create", {
              spaceId: f.shared.id,
              title: "Kickoff",
              templateId: template.id,
            }),
          ).id,
        }),
      );
      const today = new Date().toISOString().slice(0, 10);
      assert.equal(
        created.body,
        `# Kickoff\n\nDate: ${today} · Author: Editor Person · Keep {{unknown}}`,
      );
      assert.equal(created.template, false);
      assert.equal(created.version, 1);
      // Substitution happens only at creation; the template itself is unchanged.
      const again = DocumentRecord.extend({ body: z.string() }).parse(
        await asEditor("documents.document.get", { id: template.id }),
      );
      assert.match(again.body, /\{\{title\}\}/);
      await expectActionError(
        asEditor("documents.document.create", {
          spaceId: f.shared.id,
          title: "Mixed",
          templateId: template.id,
          body: "Extra",
        }),
        "INVALID_INPUT",
      );
      await expectActionError(
        asEditor("documents.document.create", {
          spaceId: f.shared.id,
          title: "Not a template",
          templateId: plain.id,
        }),
        "INVALID_INPUT",
      );
      // A template in a space the caller cannot read stays unavailable.
      const privateTemplate = DocumentRecord.parse(
        await f.run("documents.document.create", {
          spaceId: f.secret.id,
          title: "Private template",
          body: "Secret {{title}}",
          template: true,
        }),
      );
      await expectActionError(
        asOutsider("documents.document.create", {
          spaceId: f.shared.id,
          title: "Copy",
          templateId: privateTemplate.id,
        }),
        "NOT_FOUND",
      );
      await expectActionError(
        asOutsider("documents.template.list", { spaceId: f.secret.id }),
        "NOT_FOUND",
      );
      // The flag is ordinary versioned document state; omitting it keeps it.
      const kept = DocumentRecord.parse(
        await f.run("documents.document.update", {
          id: template.id,
          expectedVersion: template.version,
          title: template.title,
          body: again.body,
        }),
      );
      assert.equal(kept.template, true);
      const cleared = DocumentRecord.parse(
        await f.run("documents.document.update", {
          id: template.id,
          expectedVersion: kept.version,
          title: template.title,
          body: again.body,
          template: false,
        }),
      );
      assert.equal(cleared.template, false);
      assert.equal(
        z.array(DocumentRecord).parse(await f.run("documents.template.list", { spaceId: f.shared.id }))
          .length,
        0,
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "comments, mentions, backlinks and templates never cross workspaces",
  skipWithoutDatabase(),
  async () => {
    const f = await setup();
    const other = await createTestPlatform({ plugins: [documents] });
    try {
      const foreign = await createMember(other.platform, other.organizationId, "owner");
      const asForeign = call(other.platform, foreign.principal);
      const doc = await f.page(f.shared.id, "Tenant page", `[task](${taskLink()})`);
      const comment = DocumentCommentResult.parse(
        await f.run("documents.comment.create", { documentId: doc.id, body: "Tenant comment" }),
      );
      await expectActionError(
        asForeign("documents.comment.list", { documentId: doc.id }),
        "NOT_FOUND",
      );
      await expectActionError(
        asForeign("documents.comment.edit", {
          id: comment.comment.id,
          expectedVersion: 1,
          body: "x",
        }),
        "NOT_FOUND",
      );
      await expectActionError(
        asForeign("documents.thread.resolve", {
          id: comment.thread.id,
          expectedVersion: 1,
          resolved: true,
        }),
        "NOT_FOUND",
      );
      assert.deepEqual(
        DocumentBacklinkPage.parse(
          await asForeign("documents.backlink.list", {
            target: { module: "projects", type: "task", ids: [task] },
          }),
        ).rows,
        [],
      );
      const foreignSpace = DocumentSpace.parse(
        await asForeign("documents.space.create", { name: "Elsewhere", visibility: "workspace" }),
      );
      await expectActionError(
        asForeign("documents.document.create", {
          spaceId: foreignSpace.id,
          title: "Steal",
          templateId: doc.id,
        }),
        "NOT_FOUND",
      );
      // A member of another workspace cannot be mentioned.
      await expectActionError(
        f.run("documents.comment.create", {
          documentId: doc.id,
          body: "Hello",
          mentionIds: [foreign.userId],
        }),
        "INVALID_INPUT",
      );
    } finally {
      await other.close();
      await f.close();
    }
  },
);

test(
  "documents.document.update preserves omitted metadata, body, template flag, and backlinks",
  skipWithoutDatabase(),
  async () => {
    const { serverPlugin: crm } = await import("@owneverything/mod-crm/server");
    const { serverPlugin: projects } = await import("@owneverything/mod-projects/server");
    const { serverPlugin: support } = await import("@owneverything/mod-support/server");
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [crm, projects, support, documents],
      enableApps: ["crm", "support"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner");
      const run = call(platform, owner.principal);
      const space = DocumentSpace.parse(
        await run("documents.space.create", { name: "Engineering", visibility: "workspace" }),
      );
      const company = z.object({ id: z.uuid() }).parse(
        await run("crm.company.create", { name: "Docs Co" }),
      );
      const project = z.object({ id: z.uuid() }).parse(
        await run("projects.project.create", { name: "Docs Project", companyId: company.id }),
      );
      const createdTask = z.object({ id: z.uuid() }).parse(
        await run("projects.task.create", { projectId: project.id, title: "Linked task" }),
      );
      const ticket = z.object({ id: z.uuid() }).parse(
        await run("support.ticket.create", { subject: "Docs Ticket" }),
      );
      const doc = DocumentRecord.parse(
        await run("documents.document.create", {
          spaceId: space.id,
          title: "Architecture Spec",
          folder: "specs/v1",
          companyId: company.id,
          projectId: project.id,
          ticketId: ticket.id,
          template: true,
          body: `See [task](${taskLink(createdTask.id)}) for details.`,
        }),
      );
      // Title-only update preserves body, folder, links, template flag, and backlinks
      const retitled = DocumentRecord.parse(
        await run("documents.document.update", {
          id: doc.id,
          expectedVersion: doc.version,
          title: "Architecture Spec v2",
        }),
      );
      assert.equal(retitled.title, "Architecture Spec v2");
      assert.equal(retitled.folder, "specs/v1");
      assert.equal(retitled.companyId, company.id);
      assert.equal(retitled.projectId, project.id);
      assert.equal(retitled.ticketId, ticket.id);
      assert.equal(retitled.template, true);
      const fetched1 = DocumentRecord.extend({ body: z.string() }).parse(
        await run("documents.document.get", { id: doc.id }),
      );
      assert.equal(fetched1.body, `See [task](${taskLink(createdTask.id)}) for details.`);
      const backlinks1 = DocumentBacklinkPage.parse(
        await run("documents.backlink.list", {
          target: { module: "projects", type: "task", ids: [createdTask.id] },
        }),
      );
      assert.deepEqual(backlinks1.rows.map((r) => r.id), [doc.id]);

      // Body-only update preserves title, folder, links, and template flag
      const reworded = DocumentRecord.parse(
        await run("documents.document.update", {
          id: doc.id,
          expectedVersion: retitled.version,
          body: `Updated reference [task](${taskLink(createdTask.id)}).`,
        }),
      );
      assert.equal(reworded.title, "Architecture Spec v2");
      assert.equal(reworded.folder, "specs/v1");
      assert.equal(reworded.companyId, company.id);
      assert.equal(reworded.template, true);

      // Explicit null clears link columns while preserving title, body, folder, template
      const unlinked = DocumentRecord.parse(
        await run("documents.document.update", {
          id: doc.id,
          expectedVersion: reworded.version,
          companyId: null,
          projectId: null,
          ticketId: null,
        }),
      );
      assert.equal(unlinked.companyId, null);
      assert.equal(unlinked.projectId, null);
      assert.equal(unlinked.ticketId, null);
      assert.equal(unlinked.folder, "specs/v1");
      assert.equal(unlinked.title, "Architecture Spec v2");
      assert.equal(unlinked.template, true);
    } finally {
      await close();
    }
  },
);
