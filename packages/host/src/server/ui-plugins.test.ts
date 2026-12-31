import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  UI_PLUGIN_HTTP_ACTION_MAX_BODY_BYTES,
  UiPluginView,
} from "@owneverything/contracts";
import {
  ActionRegistry,
  ActionRuntime,
  AgentPromptRegistry,
  AttributeRegistry,
  ConfigurationRegistry,
  PluginRegistry,
  PortRegistry,
  PostgresOutboxEventBus,
  createDb,
  migrateCore,
  type Principal,
} from "@owneverything/core";
import { AccessError, user, type AuthConfig } from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import { workspacePlugin } from "@owneverything/core/workspace";
import { applyHostFrameSrcCsp } from "./entry.ts";
import { handleAction } from "./http.ts";
import { hintsFromCommittedMutation } from "./live-events.ts";
import {
  UI_PLUGIN_FRAME_CSP,
  UI_PLUGIN_USER_RATE_LIMIT_MAX_CALLS,
  buildUiPluginFrameHtml,
  getUiPluginRateBucketCountForTests,
  handleUiPluginAction,
  handleUiPluginFrame,
  resetUiPluginRateLimitsForTests,
} from "./ui-plugins.ts";
import { shouldForwardInvalidation } from "../ui-plugin-frame.tsx";
import type { Workspace } from "./workspace.ts";

beforeEach(() => {
  resetUiPluginRateLimitsForTests();
});

test("applyHostFrameSrcCsp attaches path-scoped frame-src using configured baseURL, appends to existing CSP, frames-none on /login, and turns /api/ui-plugins/* redirects into 404", () => {
  const req = new Request("http://127.0.0.1:3000/ui/daily-pulse");
  const htmlRes = new Response("<!doctype html><html></html>", {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
  const secured = applyHostFrameSrcCsp(req, htmlRes, {
    configuredBaseUrl: "https://workspace.example.com/subpath",
  });
  assert.equal(
    secured.headers.get("content-security-policy"),
    "frame-src https://workspace.example.com/api/ui-plugins/",
  );

  // Appends frame-src to an existing non-sandbox CSP that lacks frame-src.
  const withOtherCsp = new Response("<!doctype html>", {
    headers: {
      "Content-Type": "text/html",
      "Content-Security-Policy": "object-src 'none'",
    },
  });
  assert.equal(
    applyHostFrameSrcCsp(req, withOtherCsp, {
      configuredBaseUrl: "https://workspace.example.com",
    }).headers.get("content-security-policy"),
    "object-src 'none'; frame-src https://workspace.example.com/api/ui-plugins/",
  );

  // Adds frame-ancestors 'none' on /login so login pages can never be framed.
  const loginRes = applyHostFrameSrcCsp(
    new Request("https://workspace.example.com/login"),
    new Response("<!doctype html>", {
      headers: { "Content-Type": "text/html" },
    }),
  );
  assert.equal(
    loginRes.headers.get("content-security-policy"),
    "frame-src https://workspace.example.com/api/ui-plugins/; frame-ancestors 'none'",
  );

  // Converts any 3xx redirect under /api/ui-plugins/* into a plain 404.
  const redirectRes = applyHostFrameSrcCsp(
    new Request("https://workspace.example.com/api/ui-plugins/x/y"),
    new Response(null, { status: 307, headers: { location: "/login" } }),
  );
  assert.equal(redirectRes.status, 404);
  assert.equal(redirectRes.headers.get("location"), null);

  // Preserves sandboxed UI plugin frame CSP unchanged.
  const withExisting = new Response("<!doctype html>", {
    headers: {
      "Content-Type": "text/html",
      "Content-Security-Policy": UI_PLUGIN_FRAME_CSP,
    },
  });
  assert.equal(
    applyHostFrameSrcCsp(req, withExisting).headers.get("content-security-policy"),
    UI_PLUGIN_FRAME_CSP,
  );

  // Leaves JSON responses untouched.
  const jsonRes = Response.json({ ok: true });
  assert.equal(
    applyHostFrameSrcCsp(req, jsonRes).headers.get("content-security-policy"),
    null,
  );
});

test("shouldForwardInvalidation matches real hintsFromCommittedMutation output for custom modules", () => {
  const hints = hintsFromCommittedMutation({
    organizationId: "org-1",
    action: "workspace.customModule.record.create",
    touched: [
      { module: "workspace", type: "custom-record", id: "rec-1" },
      { module: "workspace", type: "custom-module", id: "mod-1" },
    ],
    input: {},
    result: {},
  });
  assert.ok(hints.length >= 2);
  const customModCaps = {
    actions: [
      {
        action: "workspace.customModule.record.list",
        moduleSlugs: ["daily-checkins"],
      },
    ],
  };
  for (const hint of hints) {
    assert.equal(shouldForwardInvalidation(hint, customModCaps), true);
  }
  assert.equal(
    shouldForwardInvalidation(
      {
        organizationId: "org-1",
        module: "workspace",
        entity: "approval",
        id: "a1",
        kind: "updated",
      },
      customModCaps,
    ),
    false,
  );
});

test("buildUiPluginFrameHtml embeds tokens, frozen bridge SDK, and rejects breakout sequences", () => {
  const html = buildUiPluginFrameHtml({
    title: "Daily <Pulse>",
    cssBody: ".card { color: var(--text); }",
    jsBody: "console.log(window.oe.context.sdkVersion);",
  });
  assert.ok(html.includes("<title>Daily &lt;Pulse&gt;</title>"));
  assert.ok(html.includes('id="oe-root"'));
  assert.ok(html.includes("Object.defineProperty(window, \"oe\""));
  assert.ok(!UI_PLUGIN_FRAME_CSP.includes("nonce-"));
  assert.ok(UI_PLUGIN_FRAME_CSP.includes("sandbox allow-scripts allow-forms"));
  assert.ok(UI_PLUGIN_FRAME_CSP.includes("connect-src 'none'"));
  assert.ok(UI_PLUGIN_FRAME_CSP.includes("form-action 'none'"));
  assert.ok(UI_PLUGIN_FRAME_CSP.includes("frame-ancestors 'self'"));

  assert.throws(() =>
    buildUiPluginFrameHtml({
      title: "Bad",
      cssBody: "",
      jsBody: "const a = '</script><script>alert(1)</script>';",
    }),
  );
});

test("handleAction allows 256 KiB UI plugin create/revision payloads while keeping 64 KiB cap for ordinary actions", async () => {
  const config: AuthConfig = {
    mode: "local",
    baseURL: "http://127.0.0.1:3000",
    secret: "test-secret-not-for-production-".repeat(2),
    organizationId: "org-1",
  };
  let seenAction: string | null = null;
  const mockWorkspace = {
    config,
    platform: {
      runtime: {
        execute: async (action: string) => {
          seenAction = action;
          return { ok: true };
        },
      },
    },
    principal: async () => ({
      organizationId: "org-1",
      actor: { kind: "user" as const, id: "user-1" },
      permissions: ["app:manage"],
    }),
  } as unknown as Workspace;

  const bigJs = "a".repeat(120_000);
  const allowedRes = await handleAction(
    new Request("http://127.0.0.1:3000/api/actions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:3000",
        cookie: "session=abc",
      },
      body: JSON.stringify({
        action: "workspace.uiPlugin.create",
        input: { slug: "big", name: "Big", jsBody: bigJs },
        idempotencyKey: "k-1",
      }),
    }),
    mockWorkspace,
  );
  assert.equal(allowedRes.status, 200);
  assert.equal(seenAction, "workspace.uiPlugin.create");

  // Exceeding UI_PLUGIN_HTTP_ACTION_MAX_BODY_BYTES is rejected with 413.
  const tooBigRes = await handleAction(
    new Request("http://127.0.0.1:3000/api/actions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:3000",
        cookie: "session=abc",
      },
      body: JSON.stringify({
        action: "workspace.uiPlugin.create",
        input: {
          slug: "huge",
          name: "Huge",
          jsBody: "a".repeat(UI_PLUGIN_HTTP_ACTION_MAX_BODY_BYTES + 1024),
        },
        idempotencyKey: "k-2",
      }),
    }),
    mockWorkspace,
  );
  assert.equal(tooBigRes.status, 413);

  // Ordinary action > 64 KiB stays rejected with 413.
  const ordinaryBig = await handleAction(
    new Request("http://127.0.0.1:3000/api/actions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:3000",
        cookie: "session=abc",
      },
      body: JSON.stringify({
        action: "crm.company.list",
        input: { pad: bigJs },
      }),
    }),
    mockWorkspace,
  );
  assert.equal(ordinaryBig.status, 413);
});

const DATABASE_URL = process.env["DATABASE_URL"];

test(
  "handleUiPluginFrame and handleUiPluginAction enforce session-only cookies, Sec-Fetch-Site, Origin, draft blocks, capabilities, and response caps",
  { skip: !DATABASE_URL },
  async () => {
    const conn = createDb(DATABASE_URL!, { max: 2 });
    const db = conn.db;
    try {
      await migrateCore(db);

    const orgId = `org-host-ui-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    const viewerId = `viewer-${randomUUID()}`;
    const now = new Date();

    await db.insert(user).values([
      {
        id: ownerId,
        name: "Owner",
        email: `${ownerId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: viewerId,
        name: "Viewer",
        email: `${viewerId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await setMembership(db, orgId, ownerId, "owner");
    await setMembership(db, orgId, viewerId, "viewer");

    const plugins = new PluginRegistry();
    const actions = new ActionRegistry(plugins);
    const attributes = new AttributeRegistry(plugins);
    const configurations = new ConfigurationRegistry();
    const ports = new PortRegistry(plugins);
    const prompts = new AgentPromptRegistry(plugins);
    const bus = new PostgresOutboxEventBus(db);
    const runtime = new ActionRuntime(db, actions, bus, ports);
    plugins.register(workspacePlugin.manifest);
    workspacePlugin.install({
      actions,
      attributes,
      configurations,
      ports,
      prompts,
      bus,
      execute: (name, input, principal, key) =>
        runtime.execute(name, input, principal, key),
    });

    const ownerPrincipal: Principal = {
      organizationId: orgId,
      actor: { kind: "user", id: ownerId },
      permissions: [
        "app:manage",
        "member:read",
        "custom-module:read",
        "custom-module:write",
      ],
    };
    const viewerPrincipal: Principal = {
      organizationId: orgId,
      actor: { kind: "user", id: viewerId },
      permissions: ["member:read", "custom-module:read"],
    };

    const workspace = {
      config: {
        mode: "local",
        baseURL: "http://127.0.0.1:3000",
        secret: "test-secret-not-for-production-".repeat(2),
        organizationId: orgId,
      },
      platform: { db, actions, runtime },
      principal: async (headers: Headers) => {
        const cookie = headers.get("cookie") ?? "";
        if (cookie.includes("role=owner")) return ownerPrincipal;
        if (cookie.includes("role=viewer")) return viewerPrincipal;
        throw new AccessError(401, "Sign in to continue");
      },
    } as unknown as Workspace;

      await runtime.execute(
        "workspace.customModule.create",
        {
          slug: "daily-checkins",
          name: "Daily Check-ins",
          fields: [{ key: "mood", label: "Mood", type: "number" }],
        },
        ownerPrincipal,
        `mod-${orgId}`,
      );
      await runtime.execute(
        "workspace.customModule.record.create",
        {
          moduleSlug: "daily-checkins",
          title: "Day 1",
          data: { mood: 5 },
        },
        ownerPrincipal,
        `rec-${orgId}`,
      );

      const created = UiPluginView.parse(
        await runtime.execute(
          "workspace.uiPlugin.create",
          {
            slug: "daily-pulse",
            name: "Daily Pulse",
            capabilities: {
              actions: [
                {
                  action: "workspace.customModule.record.list",
                  moduleSlugs: ["daily-checkins"],
                },
                {
                  action: "workspace.customModule.record.create",
                  moduleSlugs: ["daily-checkins"],
                },
              ],
            },
            jsBody: "console.log('ready');",
          },
          ownerPrincipal,
          `plugin-${orgId}`,
        ),
      );
      const revId = created.latestDraftRevision!.id;

      // 1. Frame endpoint rejects bearer auth, cross-site/self-reload, direct top-level document dest, non-owner draft preview, and live draft loads.
      const topLevelFrame = await handleUiPluginFrame(
        new Request(
          `http://127.0.0.1:3000/api/ui-plugins/${created.id}/revisions/${revId}/frame?preview=synthetic`,
          {
            headers: {
              cookie: "role=owner",
              "sec-fetch-site": "same-origin",
              "sec-fetch-dest": "document",
            },
          },
        ),
        workspace,
        { pluginId: created.id, revisionId: revId },
      );
      assert.equal(topLevelFrame.status, 403);
      const bearerFrame = await handleUiPluginFrame(
        new Request(
          `http://127.0.0.1:3000/api/ui-plugins/${created.id}/revisions/${revId}/frame?preview=synthetic`,
          {
            headers: {
              cookie: "role=owner",
              authorization: "Bearer oe_user_abc",
              "sec-fetch-site": "same-origin",
            },
          },
        ),
        workspace,
        { pluginId: created.id, revisionId: revId },
      );
      assert.equal(bearerFrame.status, 403);

      const crossSiteFrame = await handleUiPluginFrame(
        new Request(
          `http://127.0.0.1:3000/api/ui-plugins/${created.id}/revisions/${revId}/frame?preview=synthetic`,
          {
            headers: {
              cookie: "role=owner",
              "sec-fetch-site": "cross-site",
            },
          },
        ),
        workspace,
        { pluginId: created.id, revisionId: revId },
      );
      assert.equal(crossSiteFrame.status, 403);

      const viewerDraftFrame = await handleUiPluginFrame(
        new Request(
          `http://127.0.0.1:3000/api/ui-plugins/${created.id}/revisions/${revId}/frame?preview=synthetic`,
          {
            headers: {
              cookie: "role=viewer",
              "sec-fetch-site": "same-origin",
            },
          },
        ),
        workspace,
        { pluginId: created.id, revisionId: revId },
      );
      assert.equal(viewerDraftFrame.status, 403);

      const ownerDraftPreview = await handleUiPluginFrame(
        new Request(
          `http://127.0.0.1:3000/api/ui-plugins/${created.id}/revisions/${revId}/frame?preview=synthetic`,
          {
            headers: {
              cookie: "role=owner",
              "sec-fetch-site": "same-origin",
            },
          },
        ),
        workspace,
        { pluginId: created.id, revisionId: revId },
      );
      assert.equal(ownerDraftPreview.status, 200);
      assert.equal(
        ownerDraftPreview.headers.get("content-security-policy"),
        UI_PLUGIN_FRAME_CSP,
      );

      // 2. Unapproved draft cannot call live action endpoint.
      const draftAction = await handleUiPluginAction(
        new Request(
          `http://127.0.0.1:3000/api/ui-plugins/${created.id}/actions`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: "http://127.0.0.1:3000",
              cookie: "role=owner",
            },
            body: JSON.stringify({
              revisionId: revId,
              action: "workspace.customModule.record.list",
              input: { moduleSlug: "daily-checkins" },
            }),
          },
        ),
        workspace,
        { pluginId: created.id },
      );
      assert.equal(draftAction.status, 403);

      // 3. Approve rev #1 -> frame & scoped live action work; Origin: null and bearer tokens stay blocked.
      await runtime.execute(
        "workspace.uiPlugin.revision.approve",
        {
          pluginId: created.id,
          revisionId: revId,
          expectedVersion: created.version,
          contentSha256: created.latestDraftRevision!.contentSha256,
          enable: true,
        },
        ownerPrincipal,
        `approve-${orgId}`,
      );

      const nullOriginAction = await handleUiPluginAction(
        new Request(
          `http://127.0.0.1:3000/api/ui-plugins/${created.id}/actions`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: "null",
              cookie: "role=owner",
            },
            body: JSON.stringify({
              revisionId: revId,
              action: "workspace.customModule.record.list",
              input: { moduleSlug: "daily-checkins" },
            }),
          },
        ),
        workspace,
        { pluginId: created.id },
      );
      assert.equal(nullOriginAction.status, 403);

      const liveAction = await handleUiPluginAction(
        new Request(
          `http://127.0.0.1:3000/api/ui-plugins/${created.id}/actions`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: "http://127.0.0.1:3000",
              cookie: "role=viewer",
            },
            body: JSON.stringify({
              revisionId: revId,
              action: "workspace.customModule.record.list",
              input: { moduleSlug: "daily-checkins" },
            }),
          },
        ),
        workspace,
        { pluginId: created.id },
      );
      assert.equal(liveAction.status, 200);
      const body = (await liveAction.json()) as { result: Array<{ title: string }> };
      assert.equal(body.result.length, 1);
      assert.equal(body.result[0]!.title, "Day 1");

      // 4. Mutation without explicit idempotencyKey succeeds (auto-generated server-side).
      const autoKeyWrite = await handleUiPluginAction(
        new Request(
          `http://127.0.0.1:3000/api/ui-plugins/${created.id}/actions`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: "http://127.0.0.1:3000",
              cookie: "role=owner",
            },
            body: JSON.stringify({
              revisionId: revId,
              action: "workspace.customModule.record.create",
              input: {
                moduleSlug: "daily-checkins",
                title: "Auto key day",
                data: { mood: 4 },
              },
            }),
          },
        ),
        workspace,
        { pluginId: created.id },
      );
      assert.equal(autoKeyWrite.status, 200);

      // 5. Oversized action response (> 256 KiB) returns 413.
      const hugeWorkspace = {
        ...workspace!,
        platform: {
          ...workspace!.platform,
          runtime: {
            execute: async () => ({ blob: "x".repeat(300 * 1024) }),
          },
        },
      } as unknown as Workspace;
      const hugeRes = await handleUiPluginAction(
        new Request(
          `http://127.0.0.1:3000/api/ui-plugins/${created.id}/actions`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: "http://127.0.0.1:3000",
              cookie: "role=owner",
            },
            body: JSON.stringify({
              revisionId: revId,
              action: "workspace.customModule.record.list",
              input: { moduleSlug: "daily-checkins" },
            }),
          },
        ),
        hugeWorkspace,
        { pluginId: created.id },
      );
      assert.equal(hugeRes.status, 413);

      // 6. Fabricated plugin IDs never allocate per-plugin rate buckets and hit per-user 429.
      resetUiPluginRateLimitsForTests();
      let got429 = false;
      for (let i = 0; i < UI_PLUGIN_USER_RATE_LIMIT_MAX_CALLS + 5; i += 1) {
        const res = await handleUiPluginAction(
          new Request(
            `http://127.0.0.1:3000/api/ui-plugins/fake-plugin-${i}/actions`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                origin: "http://127.0.0.1:3000",
                cookie: "role=owner",
              },
              body: JSON.stringify({
                revisionId: "fake-rev",
                action: "workspace.customModule.record.list",
                input: {},
              }),
            },
          ),
          workspace,
          { pluginId: `fake-plugin-${i}` },
        );
        if (res.status === 429) {
          got429 = true;
          break;
        }
      }
      assert.equal(got429, true, "Per-user rate limit must throttle fabricated plugin ID floods");
      assert.equal(
        getUiPluginRateBucketCountForTests(),
        1,
        "Fabricated plugin IDs must never allocate per-plugin rate buckets",
      );
    } finally {
      await conn.close();
    }
  },
);
