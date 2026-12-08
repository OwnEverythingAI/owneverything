import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  ChannelRecord,
  ChannelSummary,
  MessageRecord,
  MessageView,
  DocumentSpace,
  DocumentRecord,
  PLUGIN_API_VERSION,
} from "@owneverything/contracts";
import { coreSchema, setWorkspaceAppEnabled, type Principal } from "@owneverything/core";
import { user } from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import { serverPlugin as messaging } from "@owneverything/mod-messaging/server";
import { serverPlugin as documents } from "@owneverything/mod-documents/server";
import { createPlatform } from "./platform.ts";
import { rolePermissions } from "./workspace.ts";
const url = process.env["DATABASE_URL"],
  skip = url ? false : "DATABASE_URL not set";
async function fixture(withDocuments = false) {
  const p = createPlatform(
    url!,
    withDocuments ? [messaging, documents] : [messaging],
  );
  await p.migrate();
  const organizationId = randomUUID();
  await setWorkspaceAppEnabled(p.db, organizationId, "messaging", true);
  async function person(
    role: "owner" | "editor" | "viewer",
    org = organizationId,
  ) {
    if (org !== organizationId) {
      await setWorkspaceAppEnabled(p.db, org, "messaging", true);
    }
    const id = randomUUID(),
      now = new Date();
    await p.db.insert(user).values({
      id,
      name: `Messaging ${role} ${id.slice(0, 4)}`,
      email: `${id}@example.test`,
      createdAt: now,
      updatedAt: now,
    });
    await setMembership(p.db, org, id, role);
    return {
      organizationId: org,
      actor: { kind: "user" as const, id },
      permissions: rolePermissions[role],
    };
  }
  const owner = await person("owner"),
    editor = await person("editor"),
    viewer = await person("viewer");
  const call = (
    actor: Principal,
    name: string,
    input: unknown,
    key = randomUUID(),
  ) => p.runtime.execute(name, input, actor, key);
  const create = async (visibility: "private" | "workspace" = "private") =>
    ChannelRecord.parse(
      await call(owner, "messaging.channel.create", {
        name: "Launch discussion",
        visibility,
      }),
    );
  const send = async (
    actor: Principal,
    channelId: string,
    body: string,
    parentId: string | null = null,
  ) =>
    MessageRecord.parse(
      await call(actor, "messaging.message.send", {
        channelId,
        body,
        parentId,
      }),
    );
  return { p, person, owner, editor, viewer, call, create, send };
}
test(
  "private channels protect list, history, search, threads, retries and overrides after revocation",
  { skip },
  async () => {
    const { p, person, owner, editor, call, create, send } = await fixture();
    try {
      let ch = await create();
      const root = await send(owner, ch.id, "Confidential launch");
      const anotherOwner = await person("owner"),
        outsider = await person("owner", randomUUID());
      for (const actor of [editor, anotherOwner, outsider]) {
        assert.deepEqual(await call(actor, "messaging.channel.list", {}), []);
        for (const [name, input] of [
          ["messaging.channel.get", { channelId: ch.id }],
          ["messaging.channel.members", { channelId: ch.id }],
          ["messaging.message.list", { channelId: ch.id }],
          ["messaging.message.get", { channelId: ch.id, id: root.id }],
          ["messaging.message.search", { channelId: ch.id, query: "launch" }],
          ["messaging.message.send", { channelId: ch.id, body: "No" }],
        ] as const)
          await assert.rejects(call(actor, name, input), /unavailable/);
      }
      ch = ChannelRecord.parse(
        await call(owner, "messaging.channel.share", {
          channelId: ch.id,
          userId: editor.actor.id,
          add: true,
          expectedVersion: 1,
        }),
      );
      const key = randomUUID(),
        input = { channelId: ch.id, body: "Member reply", parentId: root.id };
      const reply = await call(editor, "messaging.message.send", input, key);
      assert.deepEqual(
        await call(editor, "messaging.message.send", input, key),
        reply,
      );
      await assert.rejects(
        call(owner, "messaging.channel.share", {
          channelId: ch.id,
          userId: editor.actor.id,
          add: false,
          expectedVersion: 1,
        }),
        /changed/,
      );
      await call(owner, "messaging.channel.share", {
        channelId: ch.id,
        userId: editor.actor.id,
        add: false,
        expectedVersion: ch.version,
      });
      await assert.rejects(
        call(editor, "messaging.message.send", input, key),
        /unavailable/,
      );
      p.actions.plugins.register({
        name: "messaging-policy",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["messaging:read"],
        publishes: [],
        subscribes: [],
        actions: [],
      });
      let overrideCalls = 0;
      p.actions.override({
        plugin: "messaging-policy",
        action: "messaging.message.list",
        handler: async () => {
          overrideCalls++;
          return [];
        },
      });
      await assert.rejects(
        call(editor, "messaging.message.list", {
          channelId: ch.id,
          parentId: root.id,
        }),
        /unavailable/,
      );
      assert.equal(overrideCalls, 0);
      await setMembership(p.db, owner.organizationId, owner.actor.id, null);
      await assert.rejects(
        call(owner, "messaging.channel.list", {}),
        /membership/,
      );
    } finally {
      await p.close();
    }
  },
);
test(
  "message retries and concurrent sends preserve commit ordering and one event per logical send",
  { skip },
  async () => {
    const { p, owner, call, create } = await fixture();
    try {
      await p.migrate();
      const ch = await create("workspace"),
        key = randomUUID(),
        input = { channelId: ch.id, body: "Exactly one logical message" };
      const retries = await Promise.all(
        Array.from({ length: 5 }, () =>
          call(owner, "messaging.message.send", input, key),
        ),
      );
      assert.ok(
        retries.every((r) => JSON.stringify(r) === JSON.stringify(retries[0])),
      );
      await assert.rejects(
        call(
          owner,
          "messaging.message.send",
          { ...input, body: "Different" },
          key,
        ),
        /different request/,
      );
      await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          call(owner, "messaging.message.send", {
            channelId: ch.id,
            body: `Concurrent ${i}`,
          }),
        ),
      );
      const rows = z
        .array(MessageView)
        .parse(
          await call(owner, "messaging.message.list", { channelId: ch.id }),
        );
      assert.deepEqual(
        rows.map((m) => m.sequence),
        Array.from({ length: 13 }, (_, i) => i + 1),
      );
      const events = (await p.db.select().from(coreSchema.outbox)).filter(
        (e) =>
          e.organizationId === owner.organizationId &&
          e.type === "messaging.message.created",
      );
      assert.equal(events.length, 13);
      assert.ok(!JSON.stringify(events).includes(input.body));
      const last = rows.at(-1)!;
      const older = z.array(MessageView).parse(
        await call(owner, "messaging.message.list", {
          channelId: ch.id,
          before: last.sequence,
          limit: 3,
        }),
      );
      assert.deepEqual(
        older.map((m) => m.sequence),
        [10, 11, 12],
      );
    } finally {
      await p.close();
    }
  },
);
test(
  "threads cannot cross channels or nest, search escapes patterns, and read positions never skip future work or move backwards",
  { skip },
  async () => {
    const { p, owner, editor, viewer, call, create, send } = await fixture();
    try {
      const ch = await create("workspace"),
        other = await create("workspace");
      const root = await send(owner, ch.id, "Launch is 50% complete");
      const reply = await send(editor, ch.id, "Thread update", root.id);
      await assert.rejects(
        send(editor, other.id, "Cross-channel", root.id),
        /unavailable/,
      );
      await assert.rejects(
        send(editor, ch.id, "Nested reply", reply.id),
        /original message/,
      );
      const roots = z
        .array(MessageView)
        .parse(
          await call(viewer, "messaging.message.list", { channelId: ch.id }),
        );
      assert.equal(roots.length, 1);
      assert.equal(roots[0]!.replies, 1);
      assert.equal(
        z.array(MessageView).parse(
          await call(viewer, "messaging.message.list", {
            channelId: ch.id,
            parentId: root.id,
          }),
        )[0]!.id,
        reply.id,
      );
      assert.equal(
        z.array(MessageView).parse(
          await call(editor, "messaging.message.search", {
            channelId: ch.id,
            query: "%",
          }),
        ).length,
        1,
      );
      const summary = async () =>
        z
          .array(ChannelSummary)
          .parse(await call(editor, "messaging.channel.list", {}))
          .find((c) => c.id === ch.id)!;
      assert.equal((await summary()).unread, 1); // Own replies are not unread.
      await call(editor, "messaging.channel.read", {
        channelId: ch.id,
        sequence: 2,
      });
      await call(editor, "messaging.channel.read", {
        channelId: ch.id,
        sequence: 1,
      });
      assert.equal((await summary()).readSequence, 2);
      assert.equal((await summary()).unread, 0);
      await assert.rejects(
        call(editor, "messaging.channel.read", {
          channelId: ch.id,
          sequence: 999,
        }),
        /beyond/,
      );
      await send(owner, ch.id, "A later reply", root.id);
      assert.equal((await summary()).unread, 1);
      await assert.rejects(send(viewer, ch.id, "Viewer message"), /permission/);
      await assert.rejects(
        send(
          { ...viewer, permissions: rolePermissions.editor },
          ch.id,
          "Forged permissions",
        ),
        /read-only/,
      );
      await assert.rejects(
        send(
          { ...owner, actor: { kind: "agent", id: owner.actor.id } },
          ch.id,
          "Impersonation",
        ),
        /Enabled managed agent/,
      );
    } finally {
      await p.close();
    }
  },
);
test(
  "direct conversations are unique under concurrent opens and cannot be expanded or exposed to workspace owners",
  { skip },
  async () => {
    const { p, owner, editor, viewer, call, person } = await fixture();
    try {
      const rows = await Promise.all([
        call(owner, "messaging.direct.open", { userId: editor.actor.id }),
        call(editor, "messaging.direct.open", { userId: owner.actor.id }),
      ]);
      const ch = ChannelRecord.parse(rows[0]);
      assert.equal(ChannelRecord.parse(rows[1]).id, ch.id);
      assert.equal(
        z
          .array(ChannelSummary)
          .parse(await call(editor, "messaging.channel.list", {})).length,
        1,
      );
      const otherOwner = await person("owner");
      assert.deepEqual(
        await call(otherOwner, "messaging.channel.list", {}),
        [],
      );
      await assert.rejects(
        call(owner, "messaging.channel.share", {
          channelId: ch.id,
          userId: viewer.actor.id,
          add: true,
          expectedVersion: 1,
        }),
        /Only the private/,
      );
      await assert.rejects(
        call(owner, "messaging.direct.open", { userId: owner.actor.id }),
        /another/,
      );
      const outsider = await person("editor", randomUUID());
      await assert.rejects(
        call(owner, "messaging.direct.open", { userId: outsider.actor.id }),
        /another/,
      );
      await setMembership(p.db, editor.organizationId, editor.actor.id, null);
      await assert.rejects(
        call(editor, "messaging.channel.get", { channelId: ch.id }),
        /membership/,
      );
      await assert.rejects(
        call(owner, "messaging.direct.open", { userId: editor.actor.id }),
        /another/,
      );
    } finally {
      await p.close();
    }
  },
);
test(
  "document links validate sender access without copying private titles or content into messages",
  { skip },
  async () => {
    const { p, owner, editor, call, create } = await fixture(true);
    try {
      const ch = await create("workspace");
      const space = DocumentSpace.parse(
        await call(owner, "documents.space.create", {
          name: "Restricted knowledge",
          visibility: "private",
        }),
      );
      const doc = DocumentRecord.parse(
        await call(owner, "documents.document.create", {
          spaceId: space.id,
          title: "Private title",
          body: "Private document content",
        }),
      );
      const linked = MessageRecord.parse(
        await call(owner, "messaging.message.send", {
          channelId: ch.id,
          body: "Please review if you have access",
          documentId: doc.id,
        }),
      );
      const readable = await call(editor, "messaging.message.get", {
        channelId: ch.id,
        id: linked.id,
      });
      assert.ok(!JSON.stringify(readable).includes("Private title"));
      assert.ok(!JSON.stringify(readable).includes("Private document content"));
      await assert.rejects(
        call(editor, "documents.document.get", { id: doc.id }),
        /unavailable/,
      );
      await assert.rejects(
        call(editor, "messaging.message.send", {
          channelId: ch.id,
          body: "Unauthorized link",
          documentId: doc.id,
        }),
        /unavailable/,
      );
      await assert.rejects(
        call(owner, "messaging.channel.create", {
          name: "Missing project",
          visibility: "workspace",
          projectId: randomUUID(),
        }),
        /Projects is not enabled/,
      );
    } finally {
      await p.close();
    }
  },
);

test(
  "mentions reject non-participants and deduplicate repeated recipients safely on retry",
  { skip },
  async () => {
    const { p, owner, editor, viewer, call, create } = await fixture();
    try {
      let ch = await create();
      ch = ChannelRecord.parse(
        await call(owner, "messaging.channel.share", {
          channelId: ch.id,
          userId: editor.actor.id,
          add: true,
          expectedVersion: 1,
        }),
      );
      await assert.rejects(
        call(owner, "messaging.message.send", {
          channelId: ch.id,
          body: "Cannot notify an outsider",
          mentionIds: [viewer.actor.id],
        }),
        /participant/,
      );
      const key = randomUUID(),
        input = {
          channelId: ch.id,
          body: "Please review",
          mentionIds: [editor.actor.id, editor.actor.id],
        };
      const sent = MessageRecord.parse(
        await call(owner, "messaging.message.send", input, key),
      );
      assert.equal(sent.mentions.length, 1);
      assert.equal(sent.mentions[0]!.id, editor.actor.id);
      const replayed = MessageRecord.parse(
        await call(owner, "messaging.message.send", input, key),
      );
      assert.equal(replayed.id, sent.id);
    } finally {
      await p.close();
    }
  },
);
