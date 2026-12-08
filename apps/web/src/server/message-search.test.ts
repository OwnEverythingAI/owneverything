import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  ChannelRecord,
  MessageContext,
  MessageRecord,
  WorkspaceMessageResults,
} from "@owneverything/contracts";
import { setMembership } from "@owneverything/core/auth/admin";
import { serverPlugin as messaging } from "@owneverything/mod-messaging/server";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  enableApps,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";

test(
  "workspace message search filters private/direct conversations before stable pagination and rechecks record access",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [messaging],
      enableApps: ["messaging"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner");
      const reader = await createMember(platform, organizationId, "viewer");
      const peer = await createMember(platform, organizationId, "editor");
      const foreign = await createMember(platform, randomUUID(), "owner");
      await enableApps(platform, foreign.principal.organizationId, ["messaging"]);
      const run = call(platform, owner.principal),
        read = call(platform, reader.principal);
      const publicChannel = ChannelRecord.parse(
        await run("messaging.channel.create", {
          name: "Launch history",
          visibility: "workspace",
        }),
      );
      let privateChannel = ChannelRecord.parse(
        await run("messaging.channel.create", {
          name: "Restricted decisions",
          visibility: "private",
        }),
      );
      const direct = ChannelRecord.parse(
        await run("messaging.direct.open", { userId: peer.userId }),
      );
      const foreignChannel = ChannelRecord.parse(
        await call(platform, foreign.principal)("messaging.channel.create", {
          name: "Other tenant",
          visibility: "workspace",
        }),
      );
      const send = async (channelId: string, body: string, parentId?: string) =>
        MessageRecord.parse(
          await run("messaging.message.send", {
            channelId,
            body,
            ...(parentId ? { parentId } : {}),
          }),
        );
      const publicRows: { id: string; createdAt: string }[] = [];
      const root = await send(
        publicChannel.id,
        "Historyneedle original decision",
      );
      publicRows.push(root);
      const reply = await send(
        publicChannel.id,
        "Historyneedle reply decision",
        root.id,
      );
      publicRows.push(reply);
      for (let n = 0; n < 5; n++)
        publicRows.push(
          await send(publicChannel.id, `Historyneedle follow-up ${n}`),
        );
      const privateMessage = await send(
        privateChannel.id,
        "Historyneedle private decision",
      );
      const directMessage = await send(
        direct.id,
        "Historyneedle direct decision",
      );
      await call(platform, foreign.principal)("messaging.message.send", {
        channelId: foreignChannel.id,
        body: "Historyneedle foreign decision",
      });
      // Force equal timestamps to exercise the UUID tie-breaker rather than relying on millisecond timing.
      const timestamp = "2026-10-01T10:00:00.000Z";
      await platform.db.execute(
        sql`update messaging_messages set created_at = ${timestamp} where organization_id = ${organizationId}`,
      );
      const seen: string[] = [];
      let cursor: { createdAt: string; id: string } | undefined;
      do {
        const result = WorkspaceMessageResults.parse(
          await read("messaging.message.searchWorkspace", {
            query: "HISTORYNEEDLE",
            limit: 2,
            ...(cursor ? { cursor } : {}),
          }),
        );
        assert.ok(
          result.rows.every(
            (row) =>
              row.channelId === publicChannel.id && !Object.hasOwn(row, "body"),
          ),
        );
        seen.push(...result.rows.map((row) => row.id));
        cursor = result.nextCursor ?? undefined;
      } while (cursor);
      assert.deepEqual(
        seen,
        publicRows
          .map((row) => row.id)
          .sort()
          .reverse(),
      );
      for (const id of [privateMessage.id, directMessage.id, randomUUID()])
        await expectActionError(
          read("messaging.message.resolve", { id }),
          "NOT_FOUND",
        );
      const context = MessageContext.parse(
        await read("messaging.message.resolve", { id: reply.id }),
      );
      assert.equal(context.message.parentId, root.id);
      assert.equal(context.channel.name, publicChannel.name);
      assert.equal(context.access.write, false);
      const channelsBefore = await read("messaging.channel.list", {});
      await read("messaging.message.resolve", { id: root.id });
      assert.deepEqual(
        await read("messaging.channel.list", {}),
        channelsBefore,
        "previewing must not mark any message read",
      );
      privateChannel = ChannelRecord.parse(
        await run("messaging.channel.share", {
          channelId: privateChannel.id,
          expectedVersion: privateChannel.version,
          userId: reader.userId,
          add: true,
        }),
      );
      assert.equal(
        WorkspaceMessageResults.parse(
          await read("messaging.message.searchWorkspace", {
            query: "private decision",
          }),
        ).rows[0]?.id,
        privateMessage.id,
      );
      await run("messaging.channel.share", {
        channelId: privateChannel.id,
        expectedVersion: privateChannel.version,
        userId: reader.userId,
        add: false,
      });
      assert.deepEqual(
        WorkspaceMessageResults.parse(
          await read("messaging.message.searchWorkspace", {
            query: "private decision",
          }),
        ).rows,
        [],
      );
      await expectActionError(
        read("messaging.message.resolve", { id: privateMessage.id }),
        "NOT_FOUND",
      );
      assert.equal(
        WorkspaceMessageResults.parse(
          await call(platform, peer.principal)(
            "messaging.message.searchWorkspace",
            { query: "direct decision" },
          ),
        ).rows[0]?.id,
        directMessage.id,
      );
      const long = await send(
        publicChannel.id,
        "Before ".repeat(100) +
          "Deepneedle long decision " +
          "After ".repeat(100),
      );
      const excerpt = WorkspaceMessageResults.parse(
        await read("messaging.message.searchWorkspace", {
          query: "Deepneedle",
        }),
      ).rows[0]!;
      assert.equal(excerpt.id, long.id);
      assert.ok(excerpt.excerpt.includes("Deepneedle"));
      assert.ok(excerpt.excerpt.startsWith("…"));
      assert.ok(excerpt.excerpt.endsWith("…"));
      assert.ok(excerpt.excerpt.length <= 400);
      for (const query of ["%", "_", "\\"])
        assert.deepEqual(
          WorkspaceMessageResults.parse(
            await read("messaging.message.searchWorkspace", { query }),
          ).rows,
          [],
        );
      await send(publicChannel.id, "Literal 50%_\\ condition");
      assert.equal(
        WorkspaceMessageResults.parse(
          await read("messaging.message.searchWorkspace", { query: "50%_\\" }),
        ).rows.length,
        1,
      );
      for (const principal of [
        agentPrincipal(organizationId, ["messaging:read"]),
        servicePrincipal(organizationId, ["messaging:read"]),
        { ...reader.principal, permissions: [] },
      ]) {
        await expectActionError(
          call(platform, principal)("messaging.message.searchWorkspace", {
            query: "Historyneedle",
          }),
          "FORBIDDEN",
        );
        await expectActionError(
          call(platform, principal)("messaging.message.resolve", {
            id: root.id,
          }),
          "FORBIDDEN",
        );
      }
      await setMembership(platform.db, organizationId, reader.userId, null);
      await expectActionError(
        read("messaging.message.searchWorkspace", { query: "Historyneedle" }),
        "FORBIDDEN",
      );
      await expectActionError(
        read("messaging.message.resolve", { id: root.id }),
        "FORBIDDEN",
      );
    } finally {
      await close();
    }
  },
);
