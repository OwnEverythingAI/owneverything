import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  ChannelRecord,
  ChannelSummary,
  MessageRecord,
  MessageView,
} from "@owneverything/contracts";
import { coreSchema, setWorkspaceAppEnabled, type Principal } from "@owneverything/core";
import { user } from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import { serverPlugin as messaging } from "@owneverything/mod-messaging/server";
import { createPlatform } from "./platform.ts";
import { rolePermissions } from "./workspace.ts";

const url = process.env["DATABASE_URL"],
  skip = url ? false : "DATABASE_URL not set";

async function fixture() {
  const p = createPlatform(url!, [messaging]);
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
      name: `Interaction ${role} ${id.slice(0, 4)}`,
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
    key: string = randomUUID(),
  ) => p.runtime.execute(name, input, actor, key);
  const channel = async (visibility: "private" | "workspace" = "workspace") =>
    ChannelRecord.parse(
      await call(owner, "messaging.channel.create", {
        name: "Interaction tests",
        visibility,
      }),
    );
  const send = async (
    actor: Principal,
    channelId: string,
    body: string,
    extra: Record<string, unknown> = {},
  ) =>
    MessageRecord.parse(
      await call(actor, "messaging.message.send", {
        channelId,
        body,
        ...extra,
      }),
    );
  const list = async (actor: Principal, channelId: string, parentId?: string) =>
    z.array(MessageView).parse(
      await call(actor, "messaging.message.list", {
        channelId,
        ...(parentId ? { parentId } : {}),
      }),
    );
  const events = async (type: string) =>
    p.db
      .select()
      .from(coreSchema.outbox)
      .where(
        and(
          eq(coreSchema.outbox.organizationId, organizationId),
          eq(coreSchema.outbox.type, type),
        ),
      );
  return { p, person, owner, editor, viewer, call, channel, send, list, events };
}

test(
  "authors edit their own messages with expected versions, retries and audit events",
  { skip },
  async () => {
    const { p, owner, editor, viewer, call, channel, send, list, events } =
      await fixture();
    try {
      const ch = await channel();
      const m = await send(editor, ch.id, "Draft agenda", {
        mentionIds: [owner.actor.id],
      });
      assert.equal(m.version, 1);
      assert.equal(m.editedAt, null);
      for (const actor of [owner, viewer])
        await assert.rejects(
          call(actor, "messaging.message.edit", {
            channelId: ch.id,
            id: m.id,
            body: "Hijacked",
            expectedVersion: 1,
          }),
          actor === viewer ? /read-only|Missing permission/ : /Only the author/,
        );
      const key = randomUUID();
      const input = {
        channelId: ch.id,
        id: m.id,
        body: "Final agenda",
        expectedVersion: 1,
      };
      const edited = MessageRecord.parse(
        await call(editor, "messaging.message.edit", input, key),
      );
      assert.equal(edited.body, "Final agenda");
      assert.equal(edited.version, 2);
      assert.ok(edited.editedAt);
      assert.deepEqual(edited.mentions, m.mentions, "mentions are unchanged");
      assert.deepEqual(
        await call(editor, "messaging.message.edit", input, key),
        edited,
        "a lost response replays the receipt",
      );
      await assert.rejects(
        call(editor, "messaging.message.edit", { ...input, body: "Stale" }),
        /changed/,
      );
      assert.equal((await list(owner, ch.id))[0]!.body, "Final agenda");
      const [event] = await events("messaging.message.edited");
      assert.deepEqual(event!.payload, {
        channelId: ch.id,
        id: m.id,
        version: 2,
      });
      assert.deepEqual(event!.actor, editor.actor);
      assert.equal(
        JSON.stringify(event!.payload).includes("agenda"),
        false,
        "events carry identifiers, not message text",
      );
    } finally {
      await p.close();
    }
  },
);

test(
  "deletion leaves a tombstone, keeps thread replies, clears reactions, and retries safely",
  { skip },
  async () => {
    const { p, owner, editor, call, channel, send, list, events } =
      await fixture();
    try {
      const ch = await channel();
      const root = await send(editor, ch.id, "Secret launch codename", {
        mentionIds: [owner.actor.id],
      });
      const reply = await send(owner, ch.id, "Noted", { parentId: root.id });
      await call(owner, "messaging.message.react", {
        channelId: ch.id,
        id: root.id,
        emoji: "👍",
        add: true,
      });
      const unreadBefore = z
        .array(ChannelSummary)
        .parse(await call(owner, "messaging.channel.list", {}))
        .find((c) => c.id === ch.id)!.unread;
      await assert.rejects(
        call(owner, "messaging.message.delete", {
          channelId: ch.id,
          id: root.id,
          expectedVersion: 1,
        }),
        /Only the author/,
      );
      const key = randomUUID();
      const input = { channelId: ch.id, id: root.id, expectedVersion: 1 };
      const deleted = MessageRecord.parse(
        await call(editor, "messaging.message.delete", input, key),
      );
      assert.equal(deleted.body, "");
      assert.deepEqual(deleted.mentions, []);
      assert.ok(deleted.deletedAt);
      assert.deepEqual(
        await call(editor, "messaging.message.delete", input, key),
        deleted,
        "a lost delete response can be retried",
      );
      await assert.rejects(
        call(editor, "messaging.message.delete", {
          ...input,
          expectedVersion: deleted.version,
        }),
        /deleted/,
      );
      await assert.rejects(
        call(editor, "messaging.message.edit", {
          channelId: ch.id,
          id: root.id,
          body: "Restore",
          expectedVersion: deleted.version,
        }),
        /deleted/,
      );
      await assert.rejects(
        call(owner, "messaging.message.react", {
          channelId: ch.id,
          id: root.id,
          emoji: "🎉",
          add: true,
        }),
        /deleted/,
      );
      const [tombstone] = await list(owner, ch.id);
      assert.equal(tombstone!.body, "");
      assert.equal(tombstone!.replies, 1);
      assert.deepEqual(tombstone!.reactions, []);
      assert.equal((await list(owner, ch.id, root.id))[0]!.id, reply.id);
      assert.deepEqual(
        await call(owner, "messaging.message.search", {
          channelId: ch.id,
          query: "codename",
        }),
        [],
      );
      const unreadAfter = z
        .array(ChannelSummary)
        .parse(await call(owner, "messaging.channel.list", {}))
        .find((c) => c.id === ch.id)!.unread;
      assert.equal(unreadAfter, unreadBefore - 1);
      assert.equal((await events("messaging.message.deleted")).length, 1);
    } finally {
      await p.close();
    }
  },
);

test(
  "reactions are one per member per emoji, reader-relative and limited to writers",
  { skip },
  async () => {
    const { p, owner, editor, viewer, call, channel, send, list, events } =
      await fixture();
    try {
      const ch = await channel();
      const m = await send(owner, ch.id, "Ship it?");
      const react = (
        actor: Principal,
        emoji: string,
        add = true,
        key: string = randomUUID(),
      ) =>
        call(
          actor,
          "messaging.message.react",
          { channelId: ch.id, id: m.id, emoji, add },
          key,
        );
      await react(owner, "👍");
      await react(owner, "👍");
      const view = MessageView.parse(await react(editor, "👍"));
      assert.deepEqual(view.reactions, [{ emoji: "👍", count: 2, mine: true }]);
      await react(editor, "🎉");
      assert.deepEqual((await list(viewer, ch.id))[0]!.reactions, [
        { emoji: "👍", count: 2, mine: false },
        { emoji: "🎉", count: 1, mine: false },
      ]);
      await assert.rejects(react(viewer, "👍"), /read-only|Missing permission/);
      for (const bad of ["ok", "<b>", "👍👍👍👍👍👍👍👍👍"])
        await assert.rejects(react(owner, bad));
      const key = randomUUID();
      await react(owner, "👍", false, key);
      await react(owner, "👍", false, key);
      await react(owner, "👍", false);
      assert.deepEqual((await list(owner, ch.id))[0]!.reactions, [
        { emoji: "👍", count: 1, mine: false },
        { emoji: "🎉", count: 1, mine: false },
      ]);
      assert.equal(
        (await events("messaging.reaction.changed")).length,
        4,
        "only effective changes publish events",
      );
    } finally {
      await p.close();
    }
  },
);

test(
  "revoked members and other workspaces cannot edit, delete or react",
  { skip },
  async () => {
    const { p, person, owner, editor, call, channel, send, list } =
      await fixture();
    try {
      const privateChannel = await channel("private");
      await call(owner, "messaging.channel.share", {
        channelId: privateChannel.id,
        userId: editor.actor.id,
        add: true,
        expectedVersion: 1,
      });
      const m = await send(editor, privateChannel.id, "Private note");
      const actions = (expectedVersion: number) =>
        [
          [
            "messaging.message.edit",
            { channelId: privateChannel.id, id: m.id, body: "x", expectedVersion },
          ],
          [
            "messaging.message.delete",
            { channelId: privateChannel.id, id: m.id, expectedVersion },
          ],
          [
            "messaging.message.react",
            { channelId: privateChannel.id, id: m.id, emoji: "👀", add: true },
          ],
        ] as const;
      const outsider = await person("owner", randomUUID());
      for (const [name, input] of actions(1))
        await assert.rejects(call(outsider, name, input), /unavailable/);
      const key = randomUUID();
      await call(
        editor,
        "messaging.message.edit",
        actions(1)[0][1],
        key,
      );
      await call(owner, "messaging.channel.share", {
        channelId: privateChannel.id,
        userId: editor.actor.id,
        add: false,
        expectedVersion: 2,
      });
      for (const [name, input] of actions(2))
        await assert.rejects(call(editor, name, input), /unavailable/);
      await assert.rejects(
        call(editor, "messaging.message.edit", actions(1)[0][1], key),
        /unavailable/,
        "receipts are not replayed after revocation",
      );
      const workspace = await channel();
      const kept = await send(editor, workspace.id, "Before removal");
      await call(editor, "messaging.message.react", {
        channelId: workspace.id,
        id: kept.id,
        emoji: "✅",
        add: true,
      });
      await setMembership(p.db, editor.organizationId, editor.actor.id, null);
      await assert.rejects(
        call(editor, "messaging.message.delete", {
          channelId: workspace.id,
          id: kept.id,
          expectedVersion: 1,
        }),
        /membership/,
      );
      const [retained] = await list(owner, workspace.id);
      assert.equal(retained!.body, "Before removal");
      assert.deepEqual(retained!.reactions, [
        { emoji: "✅", count: 1, mine: false },
      ]);
      const agent = {
        ...owner,
        actor: { kind: "service" as const, id: "example.bot" },
      };
      await assert.rejects(
        call(agent, "messaging.message.react", {
          channelId: workspace.id,
          id: kept.id,
          emoji: "✅",
          add: true,
        }),
        /Only workspace members/,
      );
    } finally {
      await p.close();
    }
  },
);
