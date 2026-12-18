import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  computeInlineWebviewSyncInput,
  isWorkspaceAppsInvalidationHint,
  shouldSkipRedundantInlineSync,
} from "../App.tsx";
import type { LocalModeStatus } from "../types.ts";
import { AppViewport, formatOAuthHost } from "./AppViewport.tsx";
import {
  PairWorkspaceModal,
  validateWorkspaceUrlInput,
} from "./PairWorkspaceModal.tsx";
import { Rail } from "./Rail.tsx";
import {
  Sidebar,
  buildWorkspaceOptions,
  type SidebarWorkspaceOption,
} from "./Sidebar.tsx";

const SAMPLE_WORKSPACES: readonly SidebarWorkspaceOption[] = [
  {
    id: "ws_north",
    name: "Northstar Studio",
    connectionStatus: "connected",
  },
  {
    id: "ws_auth",
    name: "Southwind Ops",
    connectionStatus: "auth_required",
  },
  {
    id: "local",
    name: "Local Mode",
    subLabel: "PG17",
    connectionStatus: "connected",
  },
];

const STOPPED_LOCAL: LocalModeStatus = {
  mode: "local",
  initialized: true,
  pgRunning: false,
  pgPort: null,
  localOrigin: null,
  mcpUrl: null,
  nodeRunning: false,
  hasLocalKeys: true,
  dataDir: "/tmp/oe-local",
};

const RUNNING_LOCAL: LocalModeStatus = {
  ...STOPPED_LOCAL,
  pgRunning: true,
  pgPort: 54329,
  localOrigin: "http://127.0.0.1:4100",
  mcpUrl: "http://127.0.0.1:4100/api/mcp",
  nodeRunning: true,
};

describe("True Single-Rail Desktop Shell", () => {
  it("renders unified single rail with O workspace switcher, Threads, Home, dynamic enabled app modules, host modules, and bottom Settings", () => {
    const html = renderToStaticMarkup(
      createElement(Rail, {
        activeInlineView: "app",
        activeAppModule: "projects",
        enabledApps: ["projects", "documents", "crm", "inbox"],
        customModules: [{ slug: "ideas", title: "Ideas Triage" }],
        pendingApprovalsCount: 3,
        workspaces: SAMPLE_WORKSPACES,
        activeWorkspaceId: "ws_north",
        workspaceMenuOpen: false,
        onSelectInlineView: () => {},
        onSelectAppModule: () => {},
      }),
    );

    assert.match(html, /class="brand-mark"[^>]*>O</);
    assert.equal(html.includes("brand-status-dot"), false);
    assert.match(html, /data-tip="Threads"/);
    assert.match(html, /title="Threads"/);
    assert.match(html, /class="rail-nav"/);
    assert.match(html, /data-tip="Home"/);
    assert.match(html, /class="rb on"[^>]*data-tip="Projects"/);
    assert.match(html, /data-tip="Documents"/);
    assert.match(html, /data-tip="CRM"/);
    assert.match(html, /data-tip="Inbox"/);
    assert.match(html, /data-tip="Ideas Triage"/);
    // Disabled modules are filtered out
    assert.equal(html.includes('data-tip="Billing"'), false);
    assert.equal(html.includes('data-tip="Outbound"'), false);
    assert.equal(html.includes('data-tip="App"'), false);
    // Host modules + pending approvals dot
    assert.match(html, /data-tip="Approvals"/);
    assert.match(html, /class="dot"/);
    assert.match(html, /data-tip="App Catalog"/);
    assert.match(html, /data-tip="Notifications"/);
    assert.match(html, /data-tip="Audit Log"/);
    assert.match(html, /data-tip="Team &amp; Access"/);
    assert.match(html, /data-tip="Settings"/);
  });

  it("renders status dot on O switcher when active workspace is offline/auth_required/revoked and opens Workspace Switcher Popover", () => {
    const html = renderToStaticMarkup(
      createElement(Rail, {
        activeInlineView: "threads",
        pendingApprovalsCount: 0,
        workspaces: SAMPLE_WORKSPACES,
        activeWorkspaceId: "ws_auth",
        workspaceMenuOpen: true,
        onSelectInlineView: () => {},
      }),
    );

    assert.match(html, /class="brand-status-dot auth_required"/);
    assert.match(html, /role="menu"/);
    assert.match(html, /class="pop rail-ws"/);
    assert.match(html, /Northstar Studio/);
    assert.match(html, /Southwind Ops/);
    assert.match(html, /Auth required/);
    assert.match(html, /Local Mode/);
    assert.match(html, /\(PG17\)/);
    assert.match(html, /Refresh connections/);
    assert.match(html, /\+ Sign in to workspace\.\.\./);
  });

  it("renders Sidebar without duplicate .sw workspace switcher button and unmounts in App view", () => {
    const threadsHtml = renderToStaticMarkup(
      createElement(Sidebar, {
        activeInlineView: "threads",
        workspaces: SAMPLE_WORKSPACES,
        activeWorkspaceId: "ws_north",
        localStatus: STOPPED_LOCAL,
        threads: [],
        activeThreadId: null,
        creatingThread: false,
        onCreateThread: () => {},
        onSelectThread: () => {},
        onArchiveThread: () => {},
      }),
    );

    assert.match(threadsHtml, /class="side-ws-header"/);
    assert.match(threadsHtml, /Northstar Studio/);
    assert.equal(threadsHtml.includes('class="sw"'), false);
    assert.equal(threadsHtml.includes("pop biz"), false);

    const appHtml = renderToStaticMarkup(
      createElement(Sidebar, {
        activeInlineView: "app",
        workspaces: SAMPLE_WORKSPACES,
        activeWorkspaceId: "ws_north",
        localStatus: STOPPED_LOCAL,
        threads: [],
        activeThreadId: null,
        creatingThread: false,
        onCreateThread: () => {},
        onSelectThread: () => {},
        onArchiveThread: () => {},
      }),
    );
    assert.equal(appHtml, "");

    const built = buildWorkspaceOptions(
      {
        ws_north: {
          id: "ws_north",
          name: "Northstar Studio",
          baseUrl: "https://north.example",
          hasToken: true,
          connected: true,
          lastSyncAt: null,
          lastError: null,
        },
      },
      {},
      ["ws_north"],
      STOPPED_LOCAL,
    );
    assert.equal(built[0]?.id, "ws_north");
    assert.equal(built[1]?.id, "local");
  });

  it("renders AppViewport system-browser OAuth card with Open in browser + Copy sign-in link and stopped Local Mode Launch CTA", () => {
    assert.equal(
      formatOAuthHost("https://northstar.owneverything.cloud"),
      "northstar.owneverything.cloud",
    );

    const oauthHtml = renderToStaticMarkup(
      createElement(AppViewport, {
        inTauri: true,
        activeWorkspaceId: "ws_north",
        localStatus: STOPPED_LOCAL,
        localStartBusy: false,
        oauthFlow: {
          status: "awaiting_user",
          flowId: "flow_1",
          baseUrl: "https://northstar.owneverything.cloud",
          authorizeUrl:
            "https://northstar.owneverything.cloud/api/mcp/oauth/authorize?client_id=c1",
        },
        onBoundsChange: () => {},
        onLaunchOAuth: () => {},
        onOpenOAuthInBrowser: () => {},
        onCancelOAuth: () => {},
        onPasteTokenManually: () => {},
        onStartLocal: () => {},
      }),
    );
    assert.match(oauthHtml, /class="card app-oauth-card "/);
    assert.match(oauthHtml, /Sign in to northstar\.owneverything\.cloud/);
    assert.match(oauthHtml, /Open in browser/);
    assert.match(oauthHtml, /Copy sign-in link/);
    assert.match(oauthHtml, /Paste token manually/);
    assert.match(oauthHtml, /Cancel/);
    assert.equal(oauthHtml.includes("Launch Local Workspace"), false);

    // Error state renders Retry sign-in instead of dead Open in browser / Copy links
    const oauthErrorHtml = renderToStaticMarkup(
      createElement(AppViewport, {
        inTauri: true,
        activeWorkspaceId: "ws_north",
        localStatus: STOPPED_LOCAL,
        localStartBusy: false,
        oauthFlow: {
          status: "error",
          flowId: "flow_1",
          baseUrl: "https://northstar.owneverything.cloud",
          authorizeUrl: null,
          error: "Sign-in timed out after 5 minutes",
        },
        onBoundsChange: () => {},
        onLaunchOAuth: () => {},
        onRetryOAuth: () => {},
        onCancelOAuth: () => {},
        onPasteTokenManually: () => {},
        onStartLocal: () => {},
      }),
    );
    assert.match(oauthErrorHtml, /Retry sign-in/);
    assert.match(oauthErrorHtml, /Sign-in timed out after 5 minutes/);
    assert.equal(oauthErrorHtml.includes("Open in browser"), false);
    assert.equal(oauthErrorHtml.includes("Copy sign-in link"), false);

    const localStoppedHtml = renderToStaticMarkup(
      createElement(AppViewport, {
        inTauri: true,
        activeWorkspaceId: "local",
        localStatus: STOPPED_LOCAL,
        localStartBusy: false,
        oauthFlow: null,
        onBoundsChange: () => {},
        onLaunchOAuth: () => {},
        onCancelOAuth: () => {},
        onPasteTokenManually: () => {},
        onStartLocal: () => {},
      }),
    );
    assert.match(localStoppedHtml, /Launch Local Workspace/);

    const localRunningHtml = renderToStaticMarkup(
      createElement(AppViewport, {
        inTauri: true,
        activeWorkspaceId: "local",
        localStatus: RUNNING_LOCAL,
        localStartBusy: false,
        oauthFlow: null,
        onBoundsChange: () => {},
        onLaunchOAuth: () => {},
        onCancelOAuth: () => {},
        onPasteTokenManually: () => {},
        onStartLocal: () => {},
      }),
    );
    assert.equal(localRunningHtml.includes("Launch Local Workspace"), false);
  });

  it("renders PairWorkspaceModal with Sign in primary flow and collapsed/expanded Advanced token paste", () => {
    const oauthModalHtml = renderToStaticMarkup(
      createElement(PairWorkspaceModal, {
        open: true,
        initialMode: "oauth",
        inTauri: true,
        pairBusy: false,
        onClose: () => {},
        onStartOAuth: () => {},
        onSubmitManualPair: async () => {},
      }),
    );

    assert.match(oauthModalHtml, /Sign in to Workspace/);
    assert.match(oauthModalHtml, />Sign in</);
    assert.match(oauthModalHtml, /aria-expanded="false"/);
    assert.match(oauthModalHtml, />Advanced</);
    assert.equal(oauthModalHtml.includes("oe_user_..."), false);

    const advancedModalHtml = renderToStaticMarkup(
      createElement(PairWorkspaceModal, {
        open: true,
        initialMode: "advanced",
        initialBaseUrl: "https://northstar.owneverything.cloud",
        initialName: "Northstar",
        inTauri: true,
        pairBusy: false,
        onClose: () => {},
        onStartOAuth: () => {},
        onSubmitManualPair: async () => {},
      }),
    );

    assert.match(advancedModalHtml, /aria-expanded="true"/);
    assert.match(advancedModalHtml, /oe_user_\.\.\./);
    assert.match(advancedModalHtml, /https:\/\/northstar\.owneverything\.cloud/);
    assert.match(advancedModalHtml, /type="submit"[^>]*>Pair workspace</);
    assert.equal(advancedModalHtml.includes(">Sign in</button>"), false);

    // URL validation rejects non-loopback http:// and userinfo, while allowing https:// and loopback http://
    assert.deepEqual(
      validateWorkspaceUrlInput("https://northstar.owneverything.cloud/login"),
      { ok: true, origin: "https://northstar.owneverything.cloud" },
    );
    assert.deepEqual(validateWorkspaceUrlInput("http://127.0.0.1:4100/app"), {
      ok: true,
      origin: "http://127.0.0.1:4100",
    });
    assert.deepEqual(validateWorkspaceUrlInput("http://localhost:3000"), {
      ok: true,
      origin: "http://localhost:3000",
    });
    assert.equal(
      validateWorkspaceUrlInput("http://workspace.example.com").ok,
      false,
    );
    assert.equal(
      validateWorkspaceUrlInput("https://user:pass@workspace.example.com").ok,
      false,
    );
    assert.equal(validateWorkspaceUrlInput("javascript:alert(1)").ok, false);
  });

  it("top-level inline WebView controller deterministically hides on overlays, non-app views, and stopped Local Mode", () => {
    const bounds = { x: 48, y: 0, width: 960, height: 720 };

    // 1. Non-app view -> visible: false
    assert.deepEqual(
      computeInlineWebviewSyncInput({
        activeInlineView: "threads",
        activeWorkspaceId: "ws_north",
        overlayActive: false,
        oauthFlow: null,
        localRunning: false,
        pendingAppRoute: null,
        appBounds: bounds,
      }),
      { input: { visible: false }, consumePendingRoute: false },
    );

    // 2. Overlay open (e.g. O popover / search / modal) while on App -> visible: false
    assert.deepEqual(
      computeInlineWebviewSyncInput({
        activeInlineView: "app",
        activeWorkspaceId: "ws_north",
        overlayActive: true,
        oauthFlow: null,
        localRunning: false,
        pendingAppRoute: { workspaceId: "ws_north", route: { module: "crm" } },
        appBounds: bounds,
      }),
      { input: { visible: false }, consumePendingRoute: false },
    );

    // 3. Stopped Local Mode without active OAuth -> visible: false
    assert.deepEqual(
      computeInlineWebviewSyncInput({
        activeInlineView: "app",
        activeWorkspaceId: "local",
        overlayActive: false,
        oauthFlow: null,
        localRunning: false,
        pendingAppRoute: null,
        appBounds: bounds,
      }),
      { input: { visible: false }, consumePendingRoute: false },
    );

    // 4. Waiting for ResizeObserver bounds -> null (no premature IPC)
    assert.deepEqual(
      computeInlineWebviewSyncInput({
        activeInlineView: "app",
        activeWorkspaceId: "ws_north",
        overlayActive: false,
        oauthFlow: null,
        localRunning: false,
        pendingAppRoute: { workspaceId: "ws_north", route: { module: "crm" } },
        appBounds: null,
      }),
      { input: null, consumePendingRoute: false },
    );

    // 5. Ready with pending deep-link route -> visible: true + route + consumePendingRoute: true
    assert.deepEqual(
      computeInlineWebviewSyncInput({
        activeInlineView: "app",
        activeWorkspaceId: "ws_north",
        overlayActive: false,
        oauthFlow: null,
        localRunning: false,
        pendingAppRoute: {
          workspaceId: "ws_north",
          route: { module: "crm", recordType: "deal", recordId: "deal_1" },
        },
        appBounds: bounds,
      }),
      {
        input: {
          visible: true,
          workspaceId: "ws_north",
          route: { module: "crm", recordType: "deal", recordId: "deal_1" },
          bounds,
        },
        consumePendingRoute: true,
      },
    );

    // 6. Active system-browser OAuth flow keeps child WebViews hidden so the
    //    "Open in browser" + "Copy sign-in link" card remains visible and clickable.
    assert.deepEqual(
      computeInlineWebviewSyncInput({
        activeInlineView: "app",
        activeWorkspaceId: "local",
        overlayActive: false,
        oauthFlow: {
          status: "awaiting_user",
          flowId: "flow_1",
          baseUrl: "https://northstar.owneverything.cloud",
          authorizeUrl:
            "https://northstar.owneverything.cloud/api/mcp/oauth/authorize?client_id=c1",
        },
        localRunning: false,
        pendingAppRoute: null,
        appBounds: { x: 48, y: 0, width: 960, height: 720 },
      }),
      { input: { visible: false }, consumePendingRoute: false },
    );

    // 7. Regression: OAuth preparing/error states have no attached OAuth child WebView in Rust;
    // must hide child WebViews instead of sending visible: true without workspaceId.
    assert.deepEqual(
      computeInlineWebviewSyncInput({
        activeInlineView: "app",
        activeWorkspaceId: "ws_north",
        overlayActive: false,
        oauthFlow: {
          status: "preparing",
          baseUrl: "https://northstar.owneverything.cloud",
        },
        localRunning: false,
        pendingAppRoute: null,
        appBounds: { x: 48, y: 44, width: 960, height: 676 },
      }),
      { input: { visible: false }, consumePendingRoute: false },
    );
    assert.deepEqual(
      computeInlineWebviewSyncInput({
        activeInlineView: "app",
        activeWorkspaceId: "ws_north",
        overlayActive: false,
        oauthFlow: {
          status: "error",
          flowId: "flow_1",
          baseUrl: "https://northstar.owneverything.cloud",
          error: "OAuth consent denied",
        },
        localRunning: false,
        pendingAppRoute: null,
        appBounds: { x: 48, y: 44, width: 960, height: 676 },
      }),
      { input: { visible: false }, consumePendingRoute: false },
    );

    // 8. Redundant sync guard prevents double IPC when pendingAppRoute clears without changing bounds/workspace
    assert.equal(
      shouldSkipRedundantInlineSync(
        { visible: true, workspaceId: "ws_north", bounds },
        { visible: true, workspaceId: "ws_north", bounds },
      ),
      true,
    );
    assert.equal(
      shouldSkipRedundantInlineSync(
        { visible: true, workspaceId: "ws_north", bounds },
        {
          visible: true,
          workspaceId: "ws_north",
          route: { module: "projects" },
          bounds,
        },
      ),
      false,
    );
    assert.equal(
      shouldSkipRedundantInlineSync(
        { visible: true, workspaceId: "ws_north", bounds },
        { visible: true, workspaceId: "ws_south", bounds },
      ),
      false,
    );
    assert.equal(
      shouldSkipRedundantInlineSync(
        { visible: true, workspaceId: "ws_north", bounds },
        { visible: false },
      ),
      false,
    );

    // 9. Invalidation hint filter matches only workspace/catalog/app/custom_module changes
    assert.equal(isWorkspaceAppsInvalidationHint(undefined), false);
    assert.equal(isWorkspaceAppsInvalidationHint({}), false);
    assert.equal(
      isWorkspaceAppsInvalidationHint({ module: "projects", entity: "task" }),
      false,
    );
    assert.equal(
      isWorkspaceAppsInvalidationHint({ module: "workspace" }),
      true,
    );
    assert.equal(
      isWorkspaceAppsInvalidationHint({ module: "catalog", entity: "app" }),
      true,
    );
    assert.equal(
      isWorkspaceAppsInvalidationHint({ entity: "custom_module" }),
      true,
    );
  });

  it("styles.css matches .brand-mark tokens, popover coordinates, and disables .rb::after in app view", () => {
    const cssPath = path.join(
      path.dirname(new URL(import.meta.url).pathname),
      "..",
      "styles.css",
    );
    const css = fs.readFileSync(cssPath, "utf8");
    assert.match(css, /\.win\.app-active\s+\.rb::after\s*\{[\s\S]*?display:\s*none/);
    assert.match(css, /\.brand-mark\s*\{[\s\S]*?width:\s*26px;[\s\S]*?height:\s*26px;[\s\S]*?border-radius:\s*6px;/);
    assert.match(css, /\.pop\.rail-ws\s*\{[\s\S]*?left:\s*54px;[\s\S]*?top:\s*10px;/);
  });
});
