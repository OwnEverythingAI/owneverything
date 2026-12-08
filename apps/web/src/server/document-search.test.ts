import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import {
  DocumentRecord,
  DocumentSearchPage,
  DocumentSpace,
} from "@owneverything/contracts";
import { setMembership } from "@owneverything/core/auth/admin";
import { serverPlugin as documents } from "@owneverything/mod-documents/server";
import {
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";

test(
  "document search applies current space visibility before pagination and never searches another tenant",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [documents],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner");
      const reader = await createMember(platform, organizationId, "viewer");
      const foreign = await createMember(platform, randomUUID(), "owner");
      const run = call(platform, owner.principal);
      const find = (query: string, after?: string) =>
        call(platform, reader.principal)("documents.document.search", {
          query,
          limit: 2,
          ...(after ? { after } : {}),
        });
      const shared = DocumentSpace.parse(
        await run("documents.space.create", {
          name: "Shared archive",
          visibility: "workspace",
        }),
      );
      let privateSpace = DocumentSpace.parse(
        await run("documents.space.create", {
          name: "Private archive",
          visibility: "private",
        }),
      );
      const otherSpace = DocumentSpace.parse(
        await call(platform, foreign.principal)("documents.space.create", {
          name: "Another tenant",
          visibility: "workspace",
        }),
      );
      const publicIds: string[] = [];
      for (let n = 0; n < 5; n++) {
        const doc = DocumentRecord.parse(
          await run("documents.document.create", {
            spaceId: shared.id,
            title: `Release ${n}`,
            body: "Searchneedle inside the body",
          }),
        );
        publicIds.push(doc.id);
      }
      const privateDoc = DocumentRecord.parse(
        await run("documents.document.create", {
          spaceId: privateSpace.id,
          title: "Searchneedle private plan",
          body: "Never disclose this to an ungranted member",
        }),
      );
      await call(platform, foreign.principal)("documents.document.create", {
        spaceId: otherSpace.id,
        title: "Searchneedle other tenant",
        body: "",
      });
      const seen: string[] = [];
      let after: string | undefined;
      do {
        const page = DocumentSearchPage.parse(
          await find("SEARCHNEEDLE", after),
        );
        assert.ok(
          page.rows.every(
            (row) =>
              row.spaceName === shared.name &&
              row.organizationId === organizationId,
          ),
        );
        assert.ok(page.rows.every((row) => !Object.hasOwn(row, "body")));
        seen.push(...page.rows.map((row) => row.id));
        after = page.nextCursor ?? undefined;
      } while (after);
      assert.deepEqual(seen, publicIds.sort());
      privateSpace = DocumentSpace.parse(
        await run("documents.space.share", {
          id: privateSpace.id,
          expectedVersion: privateSpace.version,
          userId: reader.userId,
          role: "viewer",
        }),
      );
      assert.equal(
        DocumentSearchPage.parse(await find("private plan")).rows[0]?.id,
        privateDoc.id,
      );
      await run("documents.space.share", {
        id: privateSpace.id,
        expectedVersion: privateSpace.version,
        userId: reader.userId,
        role: null,
      });
      assert.deepEqual(
        DocumentSearchPage.parse(await find("private plan")).rows,
        [],
      );
      await expectActionError(
        call(platform, reader.principal)("documents.document.get", {
          id: privateDoc.id,
        }),
        "NOT_FOUND",
      );
      for (const query of ["%", "_", "\\"])
        assert.deepEqual(DocumentSearchPage.parse(await find(query)).rows, []);
      await run("documents.document.create", {
        spaceId: shared.id,
        title: "Literal 50%_\\ checklist",
        body: "",
      });
      assert.equal(
        DocumentSearchPage.parse(await find("50%_\\")).rows.length,
        1,
      );
      await expectActionError(
        call(platform, servicePrincipal(organizationId, ["documents:read"]))(
          "documents.document.search",
          { query: "Release" },
        ),
        "FORBIDDEN",
      );
      await expectActionError(
        platform.runtime.execute(
          "documents.document.search",
          { query: "Release" },
          { ...reader.principal, permissions: [] },
        ),
        "FORBIDDEN",
      );
      await setMembership(platform.db, organizationId, reader.userId, null);
      await expectActionError(find("Release"), "FORBIDDEN");
    } finally {
      await close();
    }
  },
);
