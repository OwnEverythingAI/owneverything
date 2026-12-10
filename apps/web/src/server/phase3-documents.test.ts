import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  DOCUMENT_BODY_MAX_LENGTH,
  DocumentCommentPage,
  DocumentCommentResult,
  DocumentRecord,
  DocumentRevision,
  DocumentSearchPage,
  DocumentSpace,
  DocumentStats,
} from "@owneverything/contracts";
import { coreSchema } from "@owneverything/core";
import { createAuth, requirePrincipal, type AuthConfig } from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import {
  corePlugins,
  handleAction,
  handleDocumentFileGet,
  type Workspace,
} from "@owneverything/host/server";
import { handleMcpHttpRequest, type McpWorkspace } from "@owneverything/mcp";
import { serverPlugin as documents } from "@owneverything/mod-documents/server";
import {
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  skipWithoutDatabase,
  type TestPlatform,
} from "@owneverything/testing";
import { rankBetween } from "../../../../modules/documents/src/position.ts";
import { rolePermissions } from "./role-permissions.ts";

test("rankBetween maintains strict base-36 lexicographic order for appends, prepends, and bisections", () => {
  assert.equal(rankBetween(null, null), "a0");
  assert.throws(() => rankBetween("b0", "a0"));
  assert.throws(() => rankBetween("a0", "a0"));
  assert.throws(() => rankBetween("a", "a0"));
  assert.throws(() => rankBetween(null, "0"));

  // Consecutive appends across boundary rollovers
  let prev = rankBetween(null, null);
  for (let i = 0; i < 120; i++) {
    const next = rankBetween(prev, null);
    assert.match(next, /^[0-9a-z]+$/);
    assert.ok(prev < next, `Expected ${prev} < ${next}`);
    prev = next;
  }

  // Rollover from 'az' and 'zz'
  assert.ok("az" < rankBetween("az", null));
  assert.ok("zz" < rankBetween("zz", null));

  // Consecutive prepends
  let head = "a0";
  for (let i = 0; i < 40; i++) {
    const before = rankBetween(null, head);
    assert.match(before, /^[0-9a-z]+$/);
    assert.ok(before < head, `Expected ${before} < ${head}`);
    head = before;
  }

  // Repeated bisections
  let left = "a0";
  const right = "a1";
  for (let i = 0; i < 30; i++) {
    const mid = rankBetween(left, right);
    assert.match(mid, /^[0-9a-z]+$/);
    assert.ok(left < mid && mid < right, `Expected ${left} < ${mid} < ${right}`);
    left = mid;
  }

  // Edge pairs with shared prefixes
  for (const [a, b] of [
    ["a", "b"],
    ["a", "a1"],
    ["a", "a01"],
    ["a0z", "a1"],
    ["0i", "1"],
  ] as const) {
    const mid = rankBetween(a, b);
    assert.match(mid, /^[0-9a-z]+$/);
    assert.ok(a < mid && mid < b, `Expected ${a} < ${mid} < ${b}`);
  }
});

const { skip } = skipWithoutDatabase();
let t: TestPlatform;
before(async () => {
  if (skip) return;
  t = await createTestPlatform({ plugins: [...corePlugins, documents] });
});
after(async () => {
  await t?.close();
});

async function setupWorkspace() {
  const organizationId = randomUUID();
  const owner = await createMember(t.platform, organizationId, "owner", {
    name: "Owner Person",
    rolePermissions,
  });
  const editor = await createMember(t.platform, organizationId, "editor", {
    name: "Editor Person",
    rolePermissions,
  });
  const viewer = await createMember(t.platform, organizationId, "viewer", {
    name: "Viewer Person",
    rolePermissions,
  });
  const asOwner = call(t.platform, owner.principal);
  const asEditor = call(t.platform, editor.principal);
  const asViewer = call(t.platform, viewer.principal);
  const space = DocumentSpace.parse(
    await asOwner("documents.space.create", {
      name: "Engineering",
      visibility: "workspace",
    }),
  );
  const config: AuthConfig = {
    mode: "local",
    baseURL: "http://127.0.0.1:3000",
    secret: "phase3-documents-test-secret-".repeat(2),
    organizationId,
  };
  const auth = createAuth(t.platform.db, config);
  const makeWorkspace = (principalOverride?: typeof owner.principal): Workspace => ({
    config,
    platform: t.platform as unknown as NonNullable<Workspace>["platform"],
    auth,
    rolePermissions,
    principal: principalOverride
      ? async () => principalOverride
      : (headers: Headers) =>
          requirePrincipal(
            t.platform.db,
            auth,
            organizationId,
            headers,
            rolePermissions,
          ),
  });
  return {
    organizationId,
    owner,
    editor,
    viewer,
    asOwner,
    asEditor,
    asViewer,
    space,
    config,
    makeWorkspace,
  };
}

test(
  "500k document bodies succeed over /api/actions and /api/mcp while other endpoints/tools remain bounded to 64 KiB",
  { skip },
  async () => {
    const s = await setupWorkspace();
    const ws = s.makeWorkspace(s.owner.principal);
    const body500k = "a".repeat(DOCUMENT_BODY_MAX_LENGTH);
    const body500k1 = "a".repeat(DOCUMENT_BODY_MAX_LENGTH + 1);

    const actionReq = (payload: unknown) =>
      new Request(`${s.config.baseURL}/api/actions`, {
        method: "POST",
        headers: {
          origin: s.config.baseURL,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      });

    // 500,000 chars over /api/actions create & update
    const createdRes = await handleAction(
      actionReq({
        action: "documents.document.create",
        input: {
          spaceId: s.space.id,
          title: "Large Page",
          body: body500k,
        },
        idempotencyKey: randomUUID(),
      }),
      ws,
    );
    assert.equal(createdRes.status, 200);
    const created = DocumentRecord.parse((await createdRes.json()).result);

    const loaded = DocumentRecord.extend({ body: z.string() }).parse(
      await s.asOwner("documents.document.get", { id: created.id }),
    );
    assert.equal(loaded.body.length, DOCUMENT_BODY_MAX_LENGTH);

    const updatedRes = await handleAction(
      actionReq({
        action: "documents.document.update",
        input: {
          id: created.id,
          expectedVersion: 1,
          body: `${"b".repeat(DOCUMENT_BODY_MAX_LENGTH)}`,
        },
        idempotencyKey: randomUUID(),
      }),
      ws,
    );
    assert.equal(updatedRes.status, 200);

    // 500,001 chars fails Zod schema validation (400)
    const overLimitRes = await handleAction(
      actionReq({
        action: "documents.document.create",
        input: {
          spaceId: s.space.id,
          title: "Too Large",
          body: body500k1,
        },
      }),
      ws,
    );
    assert.equal(overLimitRes.status, 400);

    // > 2 MiB on documents.document.create returns 413
    const over2MiBRes = await handleAction(
      actionReq({
        action: "documents.document.create",
        input: {
          spaceId: s.space.id,
          title: "Way Too Large",
          body: "x".repeat(2 * 1024 * 1024 + 100),
        },
      }),
      ws,
    );
    assert.equal(over2MiBRes.status, 413);

    // > 64 KiB on non-document action returns 413 on /api/actions
    const otherOver64k = await handleAction(
      actionReq({
        action: "documents.space.create",
        input: {
          name: "Space",
          visibility: "workspace",
          padding: "x".repeat(70_000),
        },
      }),
      ws,
    );
    assert.equal(otherOver64k.status, 413);

    // Issue Personal AI token (oe_user_...) for /api/mcp checks
    const token = (await s.asOwner("workspace.personalToken.issue", {
      name: "Docs MCP Client",
      expiresAt: null,
    })) as { secret: string };

    const mcpWs: McpWorkspace = {
      config: {
        organizationId: s.organizationId,
        baseURL: s.config.baseURL,
      },
      platform: t.platform,
      rolePermissions,
    };

    const mcpPost = (payload: unknown) =>
      handleMcpHttpRequest(
        new Request(`${s.config.baseURL}/api/mcp`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token.secret}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify(payload),
        }),
        mcpWs,
        { audit: () => {} },
      );

    // tools/list > 64 KiB -> 413
    const listTooBig = await mcpPost({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { pad: "x".repeat(70_000) },
    });
    assert.equal(listTooBig.status, 413);

    // non-document tools/call > 64 KiB -> 413
    const otherToolTooBig = await mcpPost({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "documents_space_list",
        arguments: { pad: "x".repeat(70_000) },
      },
    });
    assert.equal(otherToolTooBig.status, 413);

    // documents_document_create > 2 MiB -> 413
    const docToolOver2MiB = await mcpPost({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "documents_document_create",
        arguments: {
          retryKey: randomUUID(),
          input: {
            spaceId: s.space.id,
            title: "Too big MCP",
            body: "x".repeat(2 * 1024 * 1024 + 100),
          },
        },
      },
    });
    assert.equal(docToolOver2MiB.status, 413);

    // Real MCP client calling 500k create + 500k update via handleMcpHttpRequest
    const client = new Client({ name: "phase3-mcp-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL(`${s.config.baseURL}/api/mcp`),
      {
        authProvider: { token: async () => token.secret },
        fetch: (url, init) =>
          handleMcpHttpRequest(new Request(url, init), mcpWs, {
            audit: () => {},
          }),
      },
    );
    await client.connect(transport);
    try {
      const mcpCreatedRes = await client.callTool({
        name: "documents_document_create",
        arguments: {
          retryKey: randomUUID(),
          input: {
            spaceId: s.space.id,
            title: "MCP 500k Doc",
            body: body500k,
          },
        },
      });
      assert.equal(mcpCreatedRes.isError, undefined);
      const mcpCreated = DocumentRecord.parse(
        JSON.parse(
          (mcpCreatedRes.content as { text: string }[])[0]!.text,
        ),
      );

      const mcpUpdatedRes = await client.callTool({
        name: "documents_document_update",
        arguments: {
          retryKey: randomUUID(),
          input: {
            id: mcpCreated.id,
            expectedVersion: 1,
            body: "c".repeat(DOCUMENT_BODY_MAX_LENGTH),
          },
        },
      });
      assert.equal(mcpUpdatedRes.isError, undefined);
      const mcpLoaded = DocumentRecord.extend({ body: z.string() }).parse(
        await s.asOwner("documents.document.get", { id: mcpCreated.id }),
      );
      assert.equal(mcpLoaded.body.length, DOCUMENT_BODY_MAX_LENGTH);
      assert.equal(mcpLoaded.version, 2);

      // Personal AI can discover and invoke documents_document_move in Hybrid mode
      const { tools } = await client.listTools();
      assert.ok(tools.some((tool) => tool.name === "actions_search"));
      const moveSearch = await client.callTool({
        name: "actions_search",
        arguments: { query: "document move" },
      });
      assert.equal(moveSearch.isError, undefined);
      const moveSearchBody = JSON.parse(
        (moveSearch.content as { type: string; text?: string }[])[0]?.text ??
          "{}",
      ) as { actions: Array<{ name: string }> };
      assert.ok(
        moveSearchBody.actions.some(
          (tool) => tool.name === "documents_document_move",
        ),
      );
    } finally {
      await client.close();
      await transport.close();
    }
  },
);

test(
  "page tree hierarchy enforces cycle freedom, page-only parents, collision re-indexing without bumping sibling versions, and cover validation",
  { skip },
  async () => {
    const s = await setupWorkspace();

    // Cover validation on create (page and file) and update
    for (const badCover of [
      { type: "color", value: "rgb(255, 0, 0)" },
      { type: "gradient", value: "linear-gradient(red, url(https://evil.test/x))" },
      { type: "gradient", value: "radial-gradient(red, blue)" },
      { type: "image", value: "https://evil.test/cover.png" },
      { type: "image", value: "/api/document-files/not-a-uuid" },
      {
        type: "image",
        value: `/api/document-files/${randomUUID()}?foo=bar`,
      },
    ] as const) {
      await expectActionError(
        s.asOwner("documents.document.create", {
          spaceId: s.space.id,
          title: "Bad Cover Page",
          cover: badCover,
        }),
        "INVALID_INPUT",
      );
      await expectActionError(
        s.asOwner("documents.file.create", {
          spaceId: s.space.id,
          title: "Bad Cover File",
          cover: badCover,
          file: { fileName: "a.png", data: Buffer.from("png").toString("base64") },
        }),
        "INVALID_INPUT",
      );
    }

    const coverFile = DocumentRecord.parse(
      await s.asOwner("documents.file.create", {
        spaceId: s.space.id,
        title: "Cover Image",
        file: { fileName: "cover.png", data: Buffer.from("png").toString("base64") },
      }),
    );

    const a = DocumentRecord.parse(
      await s.asOwner("documents.document.create", {
        spaceId: s.space.id,
        title: "Page A",
        icon: "📘",
        cover: { type: "color", value: "#1e293b" },
      }),
    );
    const b = DocumentRecord.parse(
      await s.asOwner("documents.document.create", {
        spaceId: s.space.id,
        title: "Page B",
        cover: { type: "gradient", value: "linear-gradient(135deg, #111, #222)" },
      }),
    );
    const c = DocumentRecord.parse(
      await s.asOwner("documents.document.create", {
        spaceId: s.space.id,
        title: "Page C",
        cover: { type: "image", value: `/api/document-files/${coverFile.id}` },
      }),
    );
    assert.ok(a.position < b.position && b.position < c.position);

    // Search returns hierarchy & appearance metadata
    const search = DocumentSearchPage.parse(
      await s.asOwner("documents.document.search", { query: "Page C" }),
    );
    assert.equal(search.rows[0]?.cover?.type, "image");
    assert.equal(search.rows[0]?.position, c.position);

    // Cannot create or move under a file
    await expectActionError(
      s.asOwner("documents.document.create", {
        spaceId: s.space.id,
        title: "Child of file",
        parentId: coverFile.id,
      }),
      "INVALID_INPUT",
      /Parent must be a page/,
    );
    await expectActionError(
      s.asOwner("documents.document.move", {
        id: a.id,
        expectedVersion: a.version,
        parentId: coverFile.id,
      }),
      "INVALID_INPUT",
      /Parent must be a page/,
    );

    // Cross-space parent is rejected
    const otherSpace = DocumentSpace.parse(
      await s.asOwner("documents.space.create", {
        name: "Other",
        visibility: "workspace",
      }),
    );
    await expectActionError(
      s.asOwner("documents.document.create", {
        spaceId: otherSpace.id,
        title: "Cross-space child",
        parentId: a.id,
      }),
      "NOT_FOUND",
    );

    // Self-parent and cycle detection
    await expectActionError(
      s.asOwner("documents.document.move", {
        id: a.id,
        expectedVersion: a.version,
        parentId: a.id,
      }),
      "INVALID_INPUT",
      /own parent/,
    );

    const bMoved = DocumentRecord.parse(
      await s.asOwner("documents.document.move", {
        id: b.id,
        expectedVersion: b.version,
        parentId: a.id,
      }),
    );
    assert.equal(bMoved.parentId, a.id);
    assert.equal(bMoved.version, b.version + 1);
    // Moving does NOT create a content revision
    const bRevs = z
      .array(DocumentRevision.omit({ body: true }))
      .parse(await s.asOwner("documents.revision.list", { id: b.id }));
    assert.equal(bRevs.length, 1);

    const cMoved = DocumentRecord.parse(
      await s.asOwner("documents.document.move", {
        id: c.id,
        expectedVersion: c.version,
        parentId: bMoved.id,
      }),
    );
    await expectActionError(
      s.asOwner("documents.document.move", {
        id: a.id,
        expectedVersion: a.version,
        parentId: cMoved.id,
      }),
      "INVALID_INPUT",
      /descendants/,
    );
    await expectActionError(
      s.asOwner("documents.document.update", {
        id: a.id,
        expectedVersion: a.version,
        parentId: cMoved.id,
      }),
      "INVALID_INPUT",
      /descendants/,
    );

    // Update persists parentId, position, icon, cover and validates cover
    await expectActionError(
      s.asOwner("documents.document.update", {
        id: a.id,
        expectedVersion: a.version,
        cover: { type: "image", value: "https://bad.example/a.png" },
      }),
      "INVALID_INPUT",
    );
    const aUpdated = DocumentRecord.parse(
      await s.asOwner("documents.document.update", {
        id: a.id,
        expectedVersion: a.version,
        icon: "🚀",
        cover: { type: "color", value: "emerald" },
        position: "b5",
      }),
    );
    assert.equal(aUpdated.icon, "🚀");
    assert.deepEqual(aUpdated.cover, { type: "color", value: "emerald" });
    assert.equal(aUpdated.position, "b5");

    // Simulate legacy migrated siblings with identical position 'a0' and verify
    // re-indexing happens without bumping siblings' versions!
    const s1 = DocumentRecord.parse(
      await s.asOwner("documents.document.create", {
        spaceId: otherSpace.id,
        title: "Sibling 1",
        position: "a0",
      }),
    );
    const s2 = DocumentRecord.parse(
      await s.asOwner("documents.document.create", {
        spaceId: otherSpace.id,
        title: "Sibling 2",
        position: "a0",
      }),
    );
    const s3 = DocumentRecord.parse(
      await s.asOwner("documents.document.create", {
        spaceId: otherSpace.id,
        title: "Sibling 3",
      }),
    );
    const [firstAnchor, secondAnchor] = [s1, s2].sort((x, y) =>
      x.id < y.id ? -1 : 1,
    ) as [typeof s1, typeof s2];

    const s3Moved = DocumentRecord.parse(
      await s.asOwner("documents.document.move", {
        id: s3.id,
        expectedVersion: s3.version,
        parentId: null,
        afterId: firstAnchor.id,
        beforeId: secondAnchor.id,
      }),
    );
    const s1After = DocumentRecord.parse(
      await s.asOwner("documents.document.get", { id: firstAnchor.id }),
    );
    const s2After = DocumentRecord.parse(
      await s.asOwner("documents.document.get", { id: secondAnchor.id }),
    );
    assert.equal(s1After.version, 1, "Sibling 1 version must not bump on re-index");
    assert.equal(s2After.version, 1, "Sibling 2 version must not bump on re-index");
    assert.ok(
      s1After.position < s3Moved.position && s3Moved.position < s2After.position,
      `Expected ${s1After.position} < ${s3Moved.position} < ${s2After.position}`,
    );
  },
);

test(
  "auto-save coalesces within 5 minutes for the same author while preserving version 1 and checkpoints",
  { skip },
  async (tCtx) => {
    const s = await setupWorkspace();
    const t0 = Date.UTC(2026, 11, 7, 12, 0, 0);
    tCtx.mock.timers.enable({ apis: ["Date"], now: t0 });
    try {
      const doc = DocumentRecord.parse(
        await s.asOwner("documents.document.create", {
          spaceId: s.space.id,
          title: "Coalesce Doc",
          body: "v1",
        }),
      );
      assert.equal(doc.version, 1);

      // Auto-save 1 (v2) at +10s -> creates new auto revision (never overwrites v1)
      tCtx.mock.timers.tick(10_000);
      const v2 = DocumentRecord.parse(
        await s.asOwner("documents.document.update", {
          id: doc.id,
          expectedVersion: 1,
          body: "v2",
          revisionMode: "auto",
        }),
      );
      assert.equal(v2.version, 2);

      // Auto-save 2 (v3) at +60s by same author -> coalesces into v2 row (now version 3)
      tCtx.mock.timers.tick(50_000);
      const v3 = DocumentRecord.parse(
        await s.asOwner("documents.document.update", {
          id: doc.id,
          expectedVersion: 2,
          body: "v3",
          revisionMode: "auto",
        }),
      );
      assert.equal(v3.version, 3);

      let revs = z
        .array(DocumentRevision.omit({ body: true }))
        .parse(await s.asOwner("documents.revision.list", { id: doc.id }));
      assert.deepEqual(
        revs.map((r) => [r.version, r.revisionMode]),
        [
          [3, "auto"],
          [1, "checkpoint"],
        ],
      );
      assert.equal(revs[0]!.createdAt, v2.updatedAt);
      assert.equal(revs[0]!.updatedAt, v3.updatedAt);

      // Different author auto-save (v4) -> starts a new revision row
      tCtx.mock.timers.tick(10_000);
      const v4 = DocumentRecord.parse(
        await s.asEditor("documents.document.update", {
          id: doc.id,
          expectedVersion: 3,
          body: "v4 editor",
          revisionMode: "auto",
        }),
      );
      assert.equal(v4.version, 4);

      // Checkpoint by editor (v5) -> new revision row, breaks coalescing
      tCtx.mock.timers.tick(10_000);
      await s.asEditor("documents.document.update", {
        id: doc.id,
        expectedVersion: 4,
        body: "v5 checkpoint",
        revisionMode: "checkpoint",
      });

      // Auto-save after checkpoint by same editor (v6) -> new revision row
      tCtx.mock.timers.tick(10_000);
      await s.asEditor("documents.document.update", {
        id: doc.id,
        expectedVersion: 5,
        body: "v6 auto",
        revisionMode: "auto",
      });

      // Auto-save after > 5 minutes by same editor (v7) -> new revision row
      tCtx.mock.timers.tick(5 * 60 * 1000 + 1000);
      await s.asEditor("documents.document.update", {
        id: doc.id,
        expectedVersion: 6,
        body: "v7 after 5m",
        revisionMode: "auto",
      });

      revs = z
        .array(DocumentRevision.omit({ body: true }))
        .parse(await s.asOwner("documents.revision.list", { id: doc.id }));
      assert.deepEqual(
        revs.map((r) => [r.version, r.revisionMode]),
        [
          [7, "auto"],
          [6, "auto"],
          [5, "checkpoint"],
          [4, "auto"],
          [3, "auto"],
          [1, "checkpoint"],
        ],
      );

      // version = 1 preserved for documents.document.stats
      const stats = DocumentStats.parse(
        await s.asOwner("documents.document.stats", {
          from: new Date(t0 - 86_400_000).toISOString(),
          to: new Date(t0 + 86_400_000).toISOString(),
        }),
      );
      assert.equal(stats.createdTotal, 1);
    } finally {
      tCtx.mock.timers.reset();
    }
  },
);

test(
  "quote-anchored comments persist anchors, validate reply/quote rules, and omit quotes from outbox events",
  { skip },
  async () => {
    const s = await setupWorkspace();
    const doc = DocumentRecord.parse(
      await s.asOwner("documents.document.create", {
        spaceId: s.space.id,
        title: "Annotated Doc",
        body: "Hello world from Phase 3 documents.",
      }),
    );

    // Prefix/suffix without quote is rejected
    await expectActionError(
      s.asOwner("documents.comment.create", {
        documentId: doc.id,
        body: "Missing quote",
        anchorPrefix: "Hello ",
      }),
      "INVALID_INPUT",
    );

    const started = DocumentCommentResult.parse(
      await s.asOwner("documents.comment.create", {
        documentId: doc.id,
        body: "Check this phrase",
        anchorQuote: "Phase 3",
        anchorPrefix: "from ",
        anchorSuffix: " documents.",
      }),
    );
    assert.equal(started.thread.anchorQuote, "Phase 3");
    assert.equal(started.thread.anchorPrefix, "from ");
    assert.equal(started.thread.anchorSuffix, " documents.");

    // Reply with anchor is rejected
    await expectActionError(
      s.asEditor("documents.comment.create", {
        documentId: doc.id,
        threadId: started.thread.id,
        body: "Reply with anchor",
        anchorQuote: "Phase 3",
      }),
      "INVALID_INPUT",
    );

    const listed = DocumentCommentPage.parse(
      await s.asViewer("documents.comment.list", { documentId: doc.id }),
    );
    assert.equal(listed.threads[0]?.anchorQuote, "Phase 3");

    const commentEvents = await t.platform.db
      .select()
      .from(coreSchema.outbox)
      .where(
        and(
          eq(coreSchema.outbox.organizationId, s.organizationId),
          eq(coreSchema.outbox.type, "documents.comment.changed"),
        ),
      );
    for (const ev of commentEvents) {
      const json = JSON.stringify(ev.payload);
      assert.doesNotMatch(json, /Phase 3|anchorQuote|Check this phrase/);
    }
  },
);

test(
  "GET /api/document-files/$id enforces auth, live space access, Origin, raster inline vs SVG attachment, and security headers",
  { skip },
  async () => {
    const s = await setupWorkspace();
    const outsider = await createMember(t.platform, s.organizationId, "editor", {
      name: "Outsider",
      rolePermissions,
    });
    const asOutsider = call(t.platform, outsider.principal);

    const privateSpace = DocumentSpace.parse(
      await s.asOwner("documents.space.create", {
        name: "Private Files",
        visibility: "private",
      }),
    );
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

    const pngFile = DocumentRecord.parse(
      await s.asOwner("documents.file.create", {
        spaceId: privateSpace.id,
        title: "Diagram",
        file: { fileName: 'my; "diagram".png', data: pngBytes.toString("base64") },
      }),
    );
    const svgFile = DocumentRecord.parse(
      await s.asOwner("documents.file.create", {
        spaceId: privateSpace.id,
        title: "Vector",
        file: { fileName: "vector.svg", data: svgBytes.toString("base64") },
      }),
    );
    const pageDoc = DocumentRecord.parse(
      await s.asOwner("documents.document.create", {
        spaceId: privateSpace.id,
        title: "Not a file",
        body: "Hello",
      }),
    );

    const ownerWs = s.makeWorkspace(s.owner.principal);
    const viewerWs = s.makeWorkspace(s.viewer.principal);
    const authWs = s.makeWorkspace(); // real auth check (unauthenticated -> 401)

    const getReq = (id: string, origin?: string) =>
      new Request(`${s.config.baseURL}/api/document-files/${id}`, {
        method: "GET",
        ...(origin ? { headers: { origin } } : {}),
      });

    // Demo mode -> 404
    assert.equal(
      (await handleDocumentFileGet(getReq(pngFile.id), null, pngFile.id)).status,
      404,
    );
    // Unauthenticated -> 401
    assert.equal(
      (await handleDocumentFileGet(getReq(pngFile.id), authWs, pngFile.id)).status,
      401,
    );
    // Foreign Origin -> 403
    assert.equal(
      (
        await handleDocumentFileGet(
          getReq(pngFile.id, "https://evil.example"),
          ownerWs,
          pngFile.id,
        )
      ).status,
      403,
    );
    // Invalid UUID -> 400
    assert.equal(
      (await handleDocumentFileGet(getReq("not-a-uuid"), ownerWs, "not-a-uuid")).status,
      400,
    );
    // Page instead of file -> 400
    assert.equal(
      (await handleDocumentFileGet(getReq(pageDoc.id), ownerWs, pageDoc.id)).status,
      400,
    );
    // Private space without grant -> 404
    assert.equal(
      (await handleDocumentFileGet(getReq(pngFile.id), viewerWs, pngFile.id)).status,
      404,
    );

    // Grant viewer access -> 200 inline raster PNG with sanitized Content-Disposition & security headers
    const shared = DocumentSpace.parse(
      await s.asOwner("documents.space.share", {
        id: privateSpace.id,
        expectedVersion: privateSpace.version,
        userId: s.viewer.userId,
        role: "viewer",
      }),
    );
    const pngRes = await handleDocumentFileGet(
      getReq(pngFile.id),
      viewerWs,
      pngFile.id,
    );
    assert.equal(pngRes.status, 200);
    assert.equal(pngRes.headers.get("content-type"), "image/png");
    assert.match(pngRes.headers.get("content-disposition") ?? "", /^inline;/);
    assert.match(
      pngRes.headers.get("content-disposition") ?? "",
      /filename\*=UTF-8''my%3B%20%22diagram%22\.png/,
    );
    assert.equal(pngRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(pngRes.headers.get("cache-control"), "private, no-store");
    assert.equal(
      pngRes.headers.get("content-security-policy"),
      "default-src 'none'; sandbox",
    );
    assert.deepEqual(Buffer.from(await pngRes.arrayBuffer()), pngBytes);

    // SVG served as attachment + application/octet-stream (never inline image/svg+xml)
    const svgRes = await handleDocumentFileGet(
      getReq(svgFile.id, s.config.baseURL),
      viewerWs,
      svgFile.id,
    );
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get("content-type"), "application/octet-stream");
    assert.match(svgRes.headers.get("content-disposition") ?? "", /^attachment;/);
    assert.equal(
      svgRes.headers.get("content-security-policy"),
      "default-src 'none'; sandbox",
    );

    // Revoke viewer grant -> immediately 404 again
    await s.asOwner("documents.space.share", {
      id: privateSpace.id,
      expectedVersion: shared.version,
      userId: s.viewer.userId,
      role: null,
    });
    assert.equal(
      (await handleDocumentFileGet(getReq(pngFile.id), viewerWs, pngFile.id)).status,
      404,
    );

    // Removed workspace membership -> 403 on workspace file
    const wsPngFile = DocumentRecord.parse(
      await s.asOwner("documents.file.create", {
        spaceId: s.space.id,
        title: "Workspace Diagram",
        file: { fileName: "ws.png", data: pngBytes.toString("base64") },
      }),
    );
    await setMembership(t.platform.db, s.organizationId, s.viewer.userId, null);
    assert.equal(
      (await handleDocumentFileGet(getReq(wsPngFile.id), viewerWs, wsPngFile.id)).status,
      403,
    );
    // Keep unused helper quiet
    assert.ok(asOutsider);
  },
);
