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
import type {
  LocalModeStatus,
  ThreadSummary,
  ThreadTurn,
} from "../types.ts";
import { AppViewport, formatOAuthHost } from "./AppViewport.tsx";
import {
  PairWorkspaceModal,
  validateWorkspaceUrlInput,
} from "./PairWorkspaceModal.tsx";
import { Rail } from "./Rail.tsx";
import {
  Sidebar,
  buildWorkspaceOptions,
  isHiddenLegacyEmptyThread,
  type SidebarWorkspaceOption,
} from "./Sidebar.tsx";
import { SettingsView } from "./SettingsView.tsx";
import { ThreadCanvas, type ThreadCanvasProps } from "./ThreadCanvas.tsx";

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
    assert.match(css, /\.comp\s*>\s*\.modal-backdrop\s*\{[\s\S]*?max-width:\s*none/);
  });

  it("ThreadCanvas SSR renders Starting/Working state, inline turn_failed, unknown_outcome without Retry, reasoning + live toolCalls, and disabled composer on PRINCIPAL_MISMATCH", () => {
    const makeCanvasThread = (
      overrides: Partial<ThreadSummary> = {},
    ): ThreadSummary => ({
      id: "th_ssr",
      title: "SSR Thread",
      workspaceConnectionId: "ws_north",
      archivedAt: null,
      pinned: false,
      section: "default",
      executionPolicy: {
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
        capabilityProfile: "business",
      },
      environmentKind: "workspace-only",
      environmentConfig: { providerId: "codex" },
      originKind: "user",
      originRef: null,
      scheduleId: null,
      scheduleRunId: null,
      agentRunId: null,
      threadKey: null,
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      status: "idle",
      activeTurnId: null,
      providerId: "codex",
      model: null,
      lastSeq: 1,
      lastReadSeq: 1,
      unreadCount: 0,
      pendingInteractionCount: 0,
      queuedInputCount: 0,
      ...overrides,
    });

    const baseProps = (
      overrides: Partial<ThreadCanvasProps> = {},
    ): ThreadCanvasProps => ({
      workspaceName: "Northstar Studio",
      workspaceId: "ws_north",
      thread: makeCanvasThread(),
      messages: [],
      turns: [],
      streamingDelta: null,
      interactions: [],
      queuedInputs: [],
      records: [],
      toolExecutions: [],
      toolCalls: [],
      rateLimitState: null,
      principalMismatchError: null,
      draftText: "",
      scrollOffset: 0,
      snapshotLoaded: true,
      unreadCutoffSeq: null,
      stagedAttachments: [],
      contextRailOpen: false,
      providers: [
        {
          id: "codex",
          displayName: "Codex",
          supportedProfiles: ["business", "code-execution"],
          streaming: true,
          durableResume: true,
          cooperativeInterrupt: true,
          steerWhileRunning: false,
          compaction: false,
          supportsMcpHttp: true,
        },
      ],
      providerHealthById: {
        codex: {
          available: true,
          version: "0.177.3",
          binaryPath: "/usr/local/bin/codex",
        },
      },
      grantedFolders: [],
      operationsByKey: {},
      onToggleContextRail: () => {},
      onCreateThread: async () => {},
      onSendTurn: async () => {},
      onEnqueueFollowUp: async () => {},
      onAddGrantedFolder: async () => null,
      onInspectGitRepo: async () => ({
        isGitRepo: false,
        repoRoot: null,
        currentBranch: null,
        headSha: null,
        isDetached: false,
        dirtyFileCount: 0,
        branches: [],
      }),
      onUpdateThreadEnvironment: async () => {},
      onEditQueuedInput: async () => {},
      onReorderQueuedInput: async () => {},
      onCancelQueuedInput: async () => {},
      onInterruptTurn: async () => {},
      onResolveInteraction: async () => {},
      onDraftChange: () => {},
      onScrollOffsetChange: () => {},
      onStageAttachment: async () => ({ threadId: "th_ssr" }),
      onRemoveStagedAttachment: async () => {},
      onOpenExternalUrl: () => {},
      onOpenRecord: () => {},
      onLoadFullMessage: async () => {},
      ...overrides,
    });

    // 1. isRunning on empty turn renders Starting / Working state instead of .empty
    const runningHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        baseProps({
          thread: makeCanvasThread({ status: "running", activeTurnId: "t_run" }),
          turns: [
            {
              id: "t_run",
              threadId: "th_ssr",
              providerSessionId: null,
              turnSeq: 1,
              status: "running",
              principalKind: "human",
              triggerKind: "user_message",
              errorCode: null,
              errorMessage: null,
              rateLimitResetAt: null,
              startedAt: "2026-12-18T00:00:00.000Z",
              finishedAt: null,
            },
          ],
        }),
      ),
    );
    assert.match(runningHtml, /class="stream"/);
    assert.match(runningHtml, /Starting \/ Working in Northstar Studio\.\.\./);
    assert.equal(runningHtml.includes('class="empty"'), false);

    // 2. Non-rate-limit turn_failed renders inline role="alert" error
    const failedTurn: ThreadTurn = {
      id: "t_fail",
      threadId: "th_ssr",
      providerSessionId: null,
      turnSeq: 1,
      status: "failed",
      principalKind: "human",
      triggerKind: "user_message",
      errorCode: "PROTOCOL_ERROR",
      errorMessage: "Driver process exited unexpectedly",
      rateLimitResetAt: null,
      startedAt: "2026-12-18T00:00:00.000Z",
      finishedAt: "2026-12-18T00:00:01.000Z",
    };
    const failedHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        baseProps({
          thread: makeCanvasThread({ status: "failed" }),
          turns: [failedTurn],
        }),
      ),
    );
    assert.match(failedHtml, /role="alert"/);
    assert.match(failedHtml, /Turn failed \(PROTOCOL_ERROR\)/);
    assert.match(failedHtml, /Driver process exited unexpectedly/);
    assert.equal(failedHtml.includes('class="empty"'), false);

    // 3. unknown_outcome renders recovery card with toolExecutions and NO blind Retry button
    const unknownHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        baseProps({
          thread: makeCanvasThread({ status: "unknown_outcome" }),
          turns: [
            {
              ...failedTurn,
              id: "t_unk",
              status: "unknown_outcome",
              errorCode: null,
              errorMessage: "Unverified external dispatch",
            },
          ],
          toolExecutions: [
            {
              id: "te_unk_1",
              threadId: "th_ssr",
              turnId: "t_unk",
              workspaceConnectionId: "ws_north",
              canonicalAction: "crm.deal.update",
              viaTool: "actions_run",
              riskTier: "external_effect",
              retryKey: "rk-unk-123",
              inputSummary: { dealId: "deal_9" },
              status: "unknown_outcome",
              receipt: null,
              errorMessage: "Upstream 502 after send",
              actorKind: "user",
              agentId: null,
              runId: null,
              createdAt: "2026-12-18T00:00:00.000Z",
              updatedAt: "2026-12-18T00:00:01.000Z",
            },
          ],
          records: [
            {
              threadId: "th_ssr",
              workspaceId: "ws_north",
              module: "crm",
              entity: "deal",
              recordId: "deal_9",
              label: "Acme Deal",
              createdAt: "2026-12-18T00:00:01.000Z",
            },
          ],
        }),
      ),
    );
    assert.match(unknownHtml, /role="alert"/);
    assert.match(unknownHtml, /Crash recovery · uncertain outcome/);
    assert.match(unknownHtml, /crm\.deal\.update/);
    assert.match(unknownHtml, /rk-unk-123/);
    assert.match(unknownHtml, /Upstream 502 after send/);
    assert.match(unknownHtml, /Inspect deal: Acme Deal/);
    assert.equal(/\bRetry\b/i.test(unknownHtml), false);

    // 4. Reasoning renders in .reasoning-block separately from answer text, plus live toolCalls & truncated blob button
    const reasoningHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        baseProps({
          thread: makeCanvasThread({ status: "running", activeTurnId: "t_stream" }),
          messages: [
            {
              id: "m_persisted",
              threadId: "th_ssr",
              turnId: "t_prev",
              role: "assistant",
              content: {
                text: "Short preview...",
                reasoning: "Persisted chain of thought",
                truncated: true,
                byteLen: 40000,
              },
              attachments: [],
              blobPath: "/tmp/blob.txt",
              seq: 1,
              eventSeq: 2,
              finalized: true,
              createdAt: "2026-12-18T00:00:00.000Z",
              updatedAt: "2026-12-18T00:00:00.000Z",
            },
          ],
          toolCalls: [
            {
              toolCallId: "tc_live_1",
              turnId: "t_stream",
              providerSessionId: null,
              toolName: "crm_deal_search",
              canonicalAction: "crm.deal.search",
              riskTier: "read",
              inputSummary: { q: "Acme" },
              status: "started",
              seq: 5,
              createdAt: "2026-12-18T00:00:02.000Z",
              updatedAt: "2026-12-18T00:00:02.000Z",
            },
          ],
          streamingDelta: {
            turnId: "t_stream",
            messageId: "m_stream",
            reasoningText: "Live thinking step",
            answerText: "Live answer chunk",
          },
        }),
      ),
    );
    assert.match(reasoningHtml, /class="reasoning-block"/);
    assert.match(reasoningHtml, /Persisted chain of thought/);
    assert.match(reasoningHtml, /Live thinking step/);
    assert.match(reasoningHtml, /Live answer chunk/);
    assert.match(reasoningHtml, /Used 1 tool/);
    assert.match(reasoningHtml, /crm\.deal\.search/);
    assert.match(reasoningHtml, /Load full message/);

    // 5. principalMismatchError disables composer controls and shows PRINCIPAL_MISMATCH alert
    const revokedHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        baseProps({
          draftText: "Should not send",
          principalMismatchError:
            "Thread belongs to a different workspace principal",
        }),
      ),
    );
    assert.match(revokedHtml, /Principal mismatch \(PRINCIPAL_MISMATCH\)/);
    assert.match(
      revokedHtml,
      /Thread belongs to a different workspace principal/,
    );
    assert.match(revokedHtml, /<textarea[^>]*disabled=""/);
    assert.match(
      revokedHtml,
      /<button[^>]*aria-label="Send"[^>]*disabled=""/,
    );
    assert.match(
      revokedHtml,
      /<button[^>]*aria-label="Attach file"[^>]*disabled=""/,
    );

    // 6. .modal-backdrop renders directly under <section className="main"> outside .comp (no createPortal)
    const canvasSource = fs.readFileSync(
      path.join(
        path.dirname(new URL(import.meta.url).pathname),
        "ThreadCanvas.tsx",
      ),
      "utf8",
    );
    assert.equal(canvasSource.includes("createPortal"), false);
    const compCloseIdx = canvasSource.indexOf("{envModalOpen && (");
    const sectionCloseIdx = canvasSource.lastIndexOf("</section>");
    assert.ok(compCloseIdx > 0 && sectionCloseIdx > compCloseIdx);
    const modalSlice = canvasSource.slice(compCloseIdx, sectionCloseIdx);
    assert.match(modalSlice, /className="modal-backdrop"/);
    const beforeModal = canvasSource.slice(
      canvasSource.indexOf('<div className="comp"'),
      compCloseIdx,
    );
    assert.equal(beforeModal.includes("modal-backdrop"), false);
  });

  it("Gate 2 regressions: ThreadCanvas renders Load full message for >32 KiB reasoning, hides stale failed turn while newer turn runs, and avoids duplicate bubble on mid-stream reconnect", () => {
    const makeCanvasThread = (
      overrides: Partial<ThreadSummary> = {},
    ): ThreadSummary => ({
      id: "th_ssr",
      title: "SSR Thread",
      workspaceConnectionId: "ws_north",
      archivedAt: null,
      pinned: false,
      section: "default",
      executionPolicy: {
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
        capabilityProfile: "business",
      },
      environmentKind: "workspace-only",
      environmentConfig: { providerId: "codex" },
      originKind: "user",
      originRef: null,
      scheduleId: null,
      scheduleRunId: null,
      agentRunId: null,
      threadKey: null,
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      status: "idle",
      activeTurnId: null,
      providerId: "codex",
      model: null,
      lastSeq: 1,
      lastReadSeq: 1,
      unreadCount: 0,
      pendingInteractionCount: 0,
      queuedInputCount: 0,
      ...overrides,
    });

    const baseProps = (
      overrides: Partial<ThreadCanvasProps> = {},
    ): ThreadCanvasProps => ({
      workspaceName: "Northstar Studio",
      workspaceId: "ws_north",
      thread: makeCanvasThread(),
      messages: [],
      turns: [],
      streamingDelta: null,
      interactions: [],
      queuedInputs: [],
      records: [],
      toolExecutions: [],
      toolCalls: [],
      rateLimitState: null,
      principalMismatchError: null,
      draftText: "",
      scrollOffset: 0,
      snapshotLoaded: true,
      unreadCutoffSeq: null,
      stagedAttachments: [],
      contextRailOpen: false,
      providers: [],
      providerHealthById: {},
      grantedFolders: [],
      operationsByKey: {},
      onToggleContextRail: () => {},
      onCreateThread: async () => {},
      onSendTurn: async () => {},
      onEnqueueFollowUp: async () => {},
      onAddGrantedFolder: async () => null,
      onInspectGitRepo: async () => ({
        isGitRepo: false,
        repoRoot: null,
        currentBranch: null,
        headSha: null,
        isDetached: false,
        dirtyFileCount: 0,
        branches: [],
      }),
      onUpdateThreadEnvironment: async () => {},
      onEditQueuedInput: async () => {},
      onReorderQueuedInput: async () => {},
      onCancelQueuedInput: async () => {},
      onInterruptTurn: async () => {},
      onResolveInteraction: async () => {},
      onDraftChange: () => {},
      onScrollOffsetChange: () => {},
      onStageAttachment: async () => ({ threadId: "th_ssr" }),
      onRemoveStagedAttachment: async () => {},
      onOpenExternalUrl: () => {},
      onOpenRecord: () => {},
      onLoadFullMessage: async () => {},
      ...overrides,
    });

    const failedTurn: ThreadTurn = {
      id: "t_fail",
      threadId: "th_ssr",
      providerSessionId: null,
      turnSeq: 1,
      status: "failed",
      principalKind: "human",
      triggerKind: "user_message",
      errorCode: "PROTOCOL_ERROR",
      errorMessage: "Driver process exited unexpectedly",
      rateLimitResetAt: null,
      startedAt: "2026-12-18T00:00:00.000Z",
      finishedAt: "2026-12-18T00:00:01.000Z",
    };

    // 7. Regression: >32 KiB reasoning with short answer (reasoningTruncated: true, truncated: undefined) still renders Load full message
    const reasoningTruncatedHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        baseProps({
          messages: [
            {
              id: "m_rtrunc",
              threadId: "th_ssr",
              turnId: "t_prev",
              role: "assistant",
              content: {
                text: "Short answer",
                reasoning: "R".repeat(4096),
                reasoningPreview: "R".repeat(4096),
                reasoningByteLen: 36864,
                reasoningTruncated: true,
              },
              attachments: [],
              blobPath: null,
              seq: 1,
              eventSeq: 2,
              finalized: true,
              createdAt: "2026-12-18T00:00:00.000Z",
              updatedAt: "2026-12-18T00:00:00.000Z",
            },
          ],
        }),
      ),
    );
    assert.match(reasoningTruncatedHtml, /Load full message/);

    // 8. Regression: stale failed Turn 1 does not render failure card while Turn 2 is running
    const newerTurnRunningHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        baseProps({
          thread: makeCanvasThread({ status: "running", activeTurnId: "t2" }),
          turns: [
            failedTurn,
            {
              id: "t2",
              threadId: "th_ssr",
              providerSessionId: null,
              turnSeq: 2,
              status: "running",
              principalKind: "human",
              triggerKind: "user_message",
              errorCode: null,
              errorMessage: null,
              rateLimitResetAt: null,
              startedAt: "2026-12-18T00:00:02.000Z",
              finishedAt: null,
            },
          ],
        }),
      ),
    );
    assert.equal(
      newerTurnRunningHtml.includes("Driver process exited unexpectedly"),
      false,
    );

    // 9. Regression: mid-stream reconnect with unfinalized snapshot assistant message + streamingDelta renders a single assistant bubble
    const midStreamReconnectHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        baseProps({
          thread: makeCanvasThread({ status: "running", activeTurnId: "t_mid" }),
          messages: [
            {
              id: "m_mid_a",
              threadId: "th_ssr",
              turnId: "t_mid",
              role: "assistant",
              content: { text: "Partial persisted" },
              attachments: [],
              blobPath: null,
              seq: 1,
              eventSeq: 2,
              finalized: false,
              createdAt: "2026-12-18T00:00:00.000Z",
              updatedAt: "2026-12-18T00:00:00.000Z",
            },
          ],
          streamingDelta: {
            turnId: "t_mid",
            messageId: "m_mid_a",
            answerText: " + live delta",
            reasoningText: "",
          },
        }),
      ),
    );
    assert.equal(
      (midStreamReconnectHtml.match(/<div class="a">/g) ?? []).length,
      1,
    );

    // 10. pending_veto workspace_approval_link card surfaces Auto-runs soon + countdown + Run now / Cancel / Veto
    const futureVetoAt = new Date(Date.now() + 90_000).toISOString();
    const pendingVetoHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        baseProps({
          interactions: [
            {
              id: "int-veto-1",
              threadId: "th_ssr",
              turnId: null,
              kind: "workspace_approval_link",
              title: "Approval required: crm.deal.update",
              payload: {
                workspaceId: "ws_north",
                approvalId: "appr-veto-link-1",
                canonicalAction: "crm.deal.update",
                riskTier: "external_effect",
                expectedVersion: 1,
                approvalStatus: "pending_veto",
                vetoExpiresAt: futureVetoAt,
              },
              status: "pending",
              resolution: null,
              createdAt: "2026-12-19T00:00:00.000Z",
              resolvedAt: null,
            },
            {
              id: "int-veto-human",
              threadId: "th_ssr",
              turnId: null,
              kind: "workspace_approval_link",
              title: "Approval required: email.send",
              payload: {
                workspaceId: "ws_north",
                approvalId: "appr-veto-link-2",
                canonicalAction: "email.send",
                riskTier: "external_effect",
                expectedVersion: 1,
                approvalStatus: "pending_veto",
                vetoExpiresAt: futureVetoAt,
                externalSend: true,
              },
              status: "pending",
              resolution: null,
              createdAt: "2026-12-19T00:00:00.000Z",
              resolvedAt: null,
            },
            {
              id: "int-veto-done",
              threadId: "th_ssr",
              turnId: null,
              kind: "workspace_approval_link",
              title: "Approval required: crm.note.create",
              payload: {},
              status: "resolved",
              resolution: { decision: "veto", resolution: "vetoed" },
              createdAt: "2026-12-19T00:00:00.000Z",
              resolvedAt: "2026-12-19T00:01:00.000Z",
            },
          ],
        }),
      ),
    );
    assert.match(pendingVetoHtml, /Auto-runs soon/);
    assert.match(pendingVetoHtml, /Runs in /);
    assert.match(pendingVetoHtml, />Run now</);
    assert.match(pendingVetoHtml, />Cancel \/ Veto</);
    assert.match(
      pendingVetoHtml,
      /Auto-executes when the veto window expires unless vetoed\./,
    );
    assert.match(
      pendingVetoHtml,
      /Direct human confirmation is required in the workspace app to run now\./,
    );
    assert.match(pendingVetoHtml, /crm\.note\.create[\s\S]*Vetoed/);
    assert.equal(pendingVetoHtml.includes("Needs your approval"), false);
    assert.equal(pendingVetoHtml.includes("Only you can approve this."), false);
  });

  it("Stage 2 M3: Sidebar hides legacy empty New thread rows, + New thread stays enabled, Permission pill respects driver/environment, and optimistic/escalation UI renders cleanly", () => {
    const baseThread = (overrides: Partial<ThreadSummary> = {}): ThreadSummary => ({
      id: "th_base",
      title: "New thread",
      workspaceConnectionId: "ws_north",
      archivedAt: null,
      pinned: false,
      section: "default",
      executionPolicy: {
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
        capabilityProfile: "business",
        localApprovalMode: "standard",
      },
      environmentKind: "workspace-only",
      environmentConfig: { providerId: "codex" },
      originKind: "user",
      originRef: null,
      scheduleId: null,
      scheduleRunId: null,
      agentRunId: null,
      threadKey: null,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
      status: "idle",
      activeTurnId: null,
      providerId: "codex",
      model: null,
      lastSeq: 1,
      lastReadSeq: 1,
      unreadCount: 0,
      pendingInteractionCount: 0,
      queuedInputCount: 0,
      hasTurns: false,
      ...overrides,
    });

    const legacyEmpty = baseThread({ id: "th_legacy_empty" });
    const legacyFolderThread = baseThread({
      id: "th_legacy_folder",
      environmentKind: "granted-folder",
      executionPolicy: {
        ...baseThread().executionPolicy,
        capabilityProfile: "folder-read",
      },
    });
    const realThread = baseThread({
      id: "th_real",
      title: "Fix billing math",
      hasTurns: true,
    });

    assert.equal(isHiddenLegacyEmptyThread(legacyEmpty), true);
    assert.equal(
      isHiddenLegacyEmptyThread(legacyEmpty, { hasStagedAttachments: true }),
      false,
    );
    assert.equal(
      isHiddenLegacyEmptyThread(legacyEmpty, { hasDraftText: true }),
      false,
    );
    assert.equal(isHiddenLegacyEmptyThread(legacyFolderThread), false);
    assert.equal(isHiddenLegacyEmptyThread(realThread), false);

    const sidebarHtml = renderToStaticMarkup(
      createElement(Sidebar, {
        activeInlineView: "threads",
        workspaces: SAMPLE_WORKSPACES,
        activeWorkspaceId: "ws_north",
        localStatus: STOPPED_LOCAL,
        threads: [legacyEmpty, legacyFolderThread, realThread],
        activeThreadId: null,
        creatingThread: true,
        onCreateThread: () => {},
        onSelectThread: () => {},
        onArchiveThread: () => {},
      }),
    );
    assert.match(sidebarHtml, />New thread</);
    assert.equal(sidebarHtml.includes("Creating thread..."), false);
    assert.match(sidebarHtml, /Fix billing math/);
    // Legacy empty workspace-only "New thread" is hidden, while granted-folder empty thread stays visible
    assert.equal((sidebarHtml.match(/role="listitem"/g) ?? []).length, 2);

    const makeProps = (
      overrides: Partial<ThreadCanvasProps> = {},
    ): ThreadCanvasProps => ({
      workspaceName: "Northstar Studio",
      workspaceId: "ws_north",
      composeMode: "thread",
      thread: baseThread({ id: "th_1", title: "Repo thread", hasTurns: true }),
      messages: [],
      turns: [],
      streamingDelta: null,
      interactions: [],
      queuedInputs: [],
      records: [],
      toolExecutions: [],
      toolCalls: [],
      rateLimitState: null,
      principalMismatchError: null,
      draftText: "",
      scrollOffset: 0,
      snapshotLoaded: true,
      unreadCutoffSeq: null,
      stagedAttachments: [],
      contextRailOpen: false,
      providers: [
        {
          id: "codex",
          displayName: "Codex",
          supportedProfiles: [
            "business",
            "folder-read",
            "folder-write",
            "code-execution",
          ],
          supportedApprovalModes: ["standard", "accept-edits", "full-access"],
          streaming: true,
          durableResume: true,
          cooperativeInterrupt: true,
          steerWhileRunning: false,
          compaction: false,
          supportsMcpHttp: true,
        },
        {
          id: "byok",
          displayName: "API Keys (BYOK)",
          supportedProfiles: ["business"],
          supportedApprovalModes: ["standard"],
          streaming: true,
          durableResume: false,
          cooperativeInterrupt: true,
          steerWhileRunning: false,
          compaction: false,
          supportsMcpHttp: true,
        },
      ],
      providerHealthById: {
        codex: { available: true, version: "0.177.3", binaryPath: "/bin/codex" },
        byok: { available: true, version: "1.0.0", binaryPath: null },
      },
      grantedFolders: ["/Users/example/repo"],
      operationsByKey: {},
      onToggleContextRail: () => {},
      onCreateThread: async () => {},
      onSendTurn: async () => {},
      onEnqueueFollowUp: async () => {},
      onAddGrantedFolder: async () => null,
      onInspectGitRepo: async () => ({
        isGitRepo: true,
        repoRoot: "/Users/example/repo",
        currentBranch: "main",
        headSha: "abcdef1234567",
        isDetached: false,
        dirtyFileCount: 0,
        branches: ["main"],
      }),
      onUpdateThreadEnvironment: async () => {},
      onEditQueuedInput: async () => {},
      onReorderQueuedInput: async () => {},
      onCancelQueuedInput: async () => {},
      onInterruptTurn: async () => {},
      onResolveInteraction: async () => {},
      onDraftChange: () => {},
      onScrollOffsetChange: () => {},
      onStageAttachment: async () => ({ threadId: "th_1" }),
      onRemoveStagedAttachment: async () => {},
      onOpenExternalUrl: () => {},
      onOpenRecord: () => {},
      ...overrides,
    });

    // Permission pill hidden on workspace-only
    const wsOnlyHtml = renderToStaticMarkup(
      createElement(ThreadCanvas, makeProps()),
    );
    assert.equal(wsOnlyHtml.includes("perm-pill"), false);

    // Permission pill hidden when provider supports only ["standard"] (e.g. byok)
    const byokFolderHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        makeProps({
          thread: baseThread({
            id: "th_byok",
            providerId: "byok",
            environmentKind: "granted-folder",
            environmentConfig: {
              providerId: "byok",
              cwd: "/Users/example/repo",
            },
          }),
        }),
      ),
    );
    assert.equal(byokFolderHtml.includes("perm-pill"), false);

    // Active waiting_interaction provider_permission disables permission pill and omits Switch to Accept edits
    const waitingPermissionHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        makeProps({
          thread: baseThread({
            id: "th_folder_wait",
            status: "waiting_interaction",
            environmentKind: "granted-folder",
            environmentConfig: {
              providerId: "codex",
              cwd: "/Users/example/repo",
            },
            executionPolicy: {
              ...baseThread().executionPolicy,
              capabilityProfile: "folder-read",
              localApprovalMode: "standard",
            },
          }),
          interactions: [
            {
              id: "ix_perm",
              threadId: "th_folder_wait",
              turnId: "t_1",
              kind: "provider_permission",
              status: "pending",
              title: "Edit src/index.ts",
              payload: {},
              resolution: null,
              createdAt: "2026-12-19T00:00:00.000Z",
              resolvedAt: null,
            },
          ],
        }),
      ),
    );
    assert.match(
      waitingPermissionHtml,
      /class="mp perm-pill"[^>]*disabled=""[^>]*><span>Standard<\/span>/,
    );
    assert.match(waitingPermissionHtml, /Allow for session/);
    assert.equal(waitingPermissionHtml.includes("Switch to Accept edits"), false);

    // Terminal failed folder-read write-blocked turn keeps permission pill enabled and renders Switch to Accept edits
    const folderStandardHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        makeProps({
          thread: baseThread({
            id: "th_folder",
            environmentKind: "granted-folder",
            environmentConfig: {
              providerId: "codex",
              cwd: "/Users/example/repo",
            },
            executionPolicy: {
              ...baseThread().executionPolicy,
              capabilityProfile: "folder-read",
              localApprovalMode: "standard",
            },
          }),
          turns: [
            {
              id: "t_1",
              threadId: "th_folder",
              providerSessionId: null,
              turnSeq: 1,
              status: "failed",
              principalKind: "human",
              triggerKind: "user_message",
              errorCode: "POLICY_DENIED",
              errorMessage: "Write blocked in folder-read mode",
              rateLimitResetAt: null,
              startedAt: "2026-12-19T00:00:00.000Z",
              finishedAt: "2026-12-19T00:00:01.000Z",
            },
          ],
        }),
      ),
    );
    assert.match(folderStandardHtml, /class="mp perm-pill"[^>]*><span>Standard<\/span>/);
    assert.equal(/class="mp perm-pill"[^>]*disabled=""/.test(folderStandardHtml), false);
    assert.match(folderStandardHtml, /Switch to Accept edits/);

    // Compact labels for accept-edits ("Edits") and full-access ("Full")
    const editsHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        makeProps({
          thread: baseThread({
            id: "th_edits",
            environmentKind: "git-worktree",
            environmentConfig: {
              providerId: "codex",
              cwd: "/Users/example/repo",
            },
            executionPolicy: {
              ...baseThread().executionPolicy,
              capabilityProfile: "code-execution",
              localApprovalMode: "accept-edits",
            },
          }),
        }),
      ),
    );
    assert.match(editsHtml, /class="mp perm-pill"[^>]*><span>Edits<\/span>/);

    const fullHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        makeProps({
          thread: baseThread({
            id: "th_full",
            environmentKind: "git-worktree",
            environmentConfig: {
              providerId: "codex",
              cwd: "/Users/example/repo",
            },
            executionPolicy: {
              ...baseThread().executionPolicy,
              capabilityProfile: "code-execution",
              localApprovalMode: "full-access",
            },
          }),
        }),
      ),
    );
    assert.match(fullHtml, /class="mp perm-pill"[^>]*><span>Full<\/span>/);

    // Draft mode with optimistic sending & unconfirmed bubbles renders cleanly
    const draftOptimisticHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        makeProps({
          composeMode: "draft",
          thread: null,
          draftComposer: {
            workspaceConnectionId: "ws_north",
            draftId: "draft-1",
            text: "",
            attachments: [],
            providerId: "codex",
            model: null,
            effort: null,
            environmentKind: "granted-folder",
            folderPath: "/Users/example/repo",
            useWorktree: false,
            localApprovalMode: "accept-edits",
            updatedAt: "2026-12-19T00:00:00.000Z",
          },
          onRetryOptimisticSend: async () => {},
          onDismissOptimisticSend: () => {},
          optimisticSends: [
            {
              clientRequestId: "req_sending",
              threadId: "__draft__:ws_north",
              text: "Run tests in repo",
              attachments: [],
              createdAt: "2026-12-19T00:00:00.000Z",
              status: "sending",
            },
            {
              clientRequestId: "req_unconf",
              threadId: "__draft__:ws_north",
              text: "Unconfirmed prompt",
              attachments: [],
              createdAt: "2026-12-19T00:00:01.000Z",
              status: "unconfirmed",
              errorMessage:
                "Could not confirm delivery — check thread before retrying",
            },
          ],
        }),
      ),
    );
    assert.match(draftOptimisticHtml, /Run tests in repo/);
    assert.match(draftOptimisticHtml, /Sending\.\.\./);
    assert.match(draftOptimisticHtml, /Unconfirmed prompt/);
    assert.match(
      draftOptimisticHtml,
      /Could not confirm delivery — check thread before retrying/,
    );
    assert.match(draftOptimisticHtml, />Retry<\/button>/);
    assert.match(draftOptimisticHtml, />Dismiss<\/button>/);
    assert.match(
      draftOptimisticHtml,
      /class="mp perm-pill"[^>]*><span>Edits<\/span>/,
    );

    // Verify simplified Environment Modal replaces the 4 legacy capability cards & enforces draft escalation prompt
    const canvasSource = fs.readFileSync(
      path.join(
        path.dirname(new URL(import.meta.url).pathname),
        "ThreadCanvas.tsx",
      ),
      "utf8",
    );
    assert.equal(canvasSource.includes("Folder read"), false);
    assert.equal(canvasSource.includes("Folder write"), false);
    assert.match(canvasSource, /Attach folder \/ repo…/);
    assert.match(canvasSource, /Use isolated Git worktree/);
    assert.match(canvasSource, /Confirm Full access/);
    assert.match(canvasSource, /Confirm local folder access/);
    assert.match(canvasSource, /Confirm &amp; send|Confirm & send/);
  });

  it("renders dynamic providerCatalogs model/effort pills, readiness badges, and SettingsView discovery status", () => {
    const baseThread: ThreadSummary = {
      id: "th_stage3",
      title: "Model & effort thread",
      workspaceConnectionId: "ws_north",
      archivedAt: null,
      pinned: false,
      section: "today",
      executionPolicy: {
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "deny",
        },
        capabilityProfile: "business",
      },
      environmentKind: "workspace-only",
      environmentConfig: {},
      originKind: "user",
      originRef: null,
      scheduleId: null,
      scheduleRunId: null,
      agentRunId: null,
      threadKey: null,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
      status: "idle",
      activeTurnId: null,
      providerId: "codex",
      model: null,
      effort: null,
      lastSeq: 1,
      lastReadSeq: 1,
      unreadCount: 0,
      pendingInteractionCount: 0,
      queuedInputCount: 0,
    };

    const makeStage3Props = (
      overrides: Partial<ThreadCanvasProps> = {},
    ): ThreadCanvasProps => ({
      workspaceName: "Northstar Studio",
      workspaceId: "ws_north",
      thread: baseThread,
      messages: [],
      turns: [],
      streamingDelta: null,
      interactions: [],
      queuedInputs: [],
      records: [],
      toolExecutions: [],
      rateLimitState: null,
      principalMismatchError: null,
      draftText: "",
      scrollOffset: 0,
      snapshotLoaded: true,
      unreadCutoffSeq: null,
      stagedAttachments: [],
      contextRailOpen: false,
      providers: [],
      providerHealthById: {},
      grantedFolders: [],
      operationsByKey: {},
      onToggleContextRail: () => {},
      onCreateThread: async () => {},
      onSendTurn: async () => {},
      onEnqueueFollowUp: async () => {},
      onAddGrantedFolder: async () => null,
      onInspectGitRepo: async () => ({
        isGitRepo: false,
        repoRoot: null,
        currentBranch: null,
        headSha: null,
        isDetached: false,
        dirtyFileCount: 0,
        branches: [],
      }),
      onUpdateThreadEnvironment: async () => {},
      onEditQueuedInput: async () => {},
      onReorderQueuedInput: async () => {},
      onCancelQueuedInput: async () => {},
      onInterruptTurn: async () => {},
      onResolveInteraction: async () => {},
      onDraftChange: () => {},
      onScrollOffsetChange: () => {},
      onStageAttachment: async () => ({ threadId: "th_stage3" }),
      onRemoveStagedAttachment: async () => {},
      onOpenExternalUrl: () => {},
      onOpenRecord: () => {},
      ...overrides,
    });

    const codexCatalog = {
      providerId: "codex",
      models: [
        {
          id: "gpt-5.4",
          provider: "codex",
          label: "GPT-5.4",
          ready: true,
          isDefault: true,
          supportsEffort: true,
          supportedReasoningEfforts: [
            { value: "low", label: "Low" },
            { value: "high", label: "High" },
          ],
          source: "live" as const,
        },
      ],
      defaultModel: "gpt-5.4",
      reasoningLevels: [
        { value: "low", label: "Low" },
        { value: "high", label: "High" },
      ],
      defaultReasoningEffort: "medium",
      source: "live" as const,
      discoveredAt: "2026-12-19T00:00:00.000Z",
      stale: false,
      error: null,
      health: {
        available: true,
        installed: true,
        protocolCompatible: true,
        authenticated: true,
        usable: true,
        authStatus: "authenticated" as const,
        discoveryStatus: "live" as const,
        version: "0.99.0",
        binaryPath: "/usr/local/bin/codex",
      },
    };

    const claudeFallbackCatalog = {
      providerId: "claude",
      models: [
        {
          id: "claude-sonnet-4-6",
          provider: "claude",
          label: "Claude Sonnet 4.6",
          ready: true,
          source: "fallback" as const,
        },
      ],
      defaultModel: "claude-sonnet-4-6",
      reasoningLevels: [
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
      ],
      defaultReasoningEffort: "medium",
      source: "fallback" as const,
      discoveredAt: "2026-12-19T00:00:00.000Z",
      stale: true,
      error: "Offline",
      health: {
        available: true,
        installed: true,
        protocolCompatible: true,
        authenticated: false,
        usable: false,
        authStatus: "unauthenticated" as const,
        discoveryStatus: "fallback" as const,
        version: "2.1.0",
        binaryPath: "/usr/local/bin/claude",
      },
    };

    const canvasHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        makeStage3Props({
          providers: [
            {
              id: "codex",
              displayName: "Codex",
              supportedProfiles: ["business", "code-execution"],
              supportedApprovalModes: ["standard", "accept-edits", "full-access"],
              streaming: true,
              durableResume: true,
              cooperativeInterrupt: true,
              steerWhileRunning: true,
              compaction: false,
              supportsMcpHttp: true,
            },
            {
              id: "claude",
              displayName: "Claude Code",
              supportedProfiles: ["business", "code-execution"],
              supportedApprovalModes: ["standard", "accept-edits", "full-access"],
              streaming: true,
              durableResume: true,
              cooperativeInterrupt: true,
              steerWhileRunning: false,
              compaction: false,
              supportsMcpHttp: true,
            },
          ],
          providerCatalogs: {
            codex: codexCatalog,
            claude: claudeFallbackCatalog,
          },
          composerSelection: {
            providerId: "codex",
            model: "gpt-5.4",
            effort: "high",
            dirty: true,
          },
        }),
      ),
    );
    assert.match(canvasHtml, /GPT-5\.4/);
    assert.match(canvasHtml, /High/);
    assert.match(canvasHtml, /Provider, model and reasoning/);

    // Readiness pill warning when active provider requires sign in
    const unauthCanvasHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        makeStage3Props({
          providers: [
            {
              id: "claude",
              displayName: "Claude Code",
              supportedProfiles: ["business", "code-execution"],
              streaming: true,
              durableResume: true,
              cooperativeInterrupt: true,
              steerWhileRunning: false,
              compaction: false,
              supportsMcpHttp: true,
            },
          ],
          providerCatalogs: {
            claude: claudeFallbackCatalog,
          },
          composerSelection: {
            providerId: "claude",
            model: null,
            effort: null,
            dirty: false,
          },
        }),
      ),
    );
    assert.match(unauthCanvasHtml, /Sign in required/);
    assert.match(unauthCanvasHtml, /Claude Code/);

    const settingsHtml = renderToStaticMarkup(
      createElement(SettingsView, {
        inTauri: true,
        localStatus: null,
        sidecarStatus: null,
        activeWorkspaceId: "ws_north",
        workspaces: [],
        connections: [],
        providers: [
          {
            id: "codex",
            displayName: "Codex",
            supportedProfiles: ["business", "code-execution"],
            streaming: true,
            durableResume: true,
            cooperativeInterrupt: true,
            steerWhileRunning: true,
            compaction: false,
            supportsMcpHttp: true,
          },
          {
            id: "claude",
            displayName: "Claude Code",
            supportedProfiles: ["business", "code-execution"],
            streaming: true,
            durableResume: true,
            cooperativeInterrupt: true,
            steerWhileRunning: false,
            compaction: false,
            supportsMcpHttp: true,
          },
        ],
        providerHealthById: {
          codex: codexCatalog.health,
          claude: claudeFallbackCatalog.health,
          agy: {
            available: false,
            installed: false,
            protocolCompatible: false,
            usable: false,
            discoveryStatus: "unavailable",
            version: null,
            binaryPath: null,
            errorCode: "BINARY_MISSING",
          },
        },
        providerCatalogs: {
          codex: codexCatalog,
          claude: claudeFallbackCatalog,
        },
        providerUsageById: {},
        grantedFolders: [],
        cliProbes: [],
        providerOverrides: {},
        byokCredentials: [],
        deviceGrants: [],
        notificationPrefs: null,
        keepRunningInTray: true,
        operationsByKey: {},
        onStartLocal: async () => {},
        onStopLocal: async () => {},
        onOpenLocalWindow: async () => {},
        onOpenPairModal: () => {},
        onOpenMoveToCloud: () => {},
        onOpenWorkspaceWindow: async () => {},
        onUnpairWorkspace: async () => {},
        onRefreshConnections: async () => {},
        onRetrySidecar: async () => {},
        onAddGrantedFolder: async () => {},
        onRemoveGrantedFolder: async () => {},
        onSaveProviderOverrides: async (o) => o,
        onProbeProviders: async () => {},
        onRefreshProviderModels: async () => {},
        onRefreshUsage: async () => {},
        onRefreshDeviceGrants: async () => {},
        onGrantDeviceExecution: async () => {},
        onRevokeDeviceExecution: async () => {},
        onSaveNotificationPrefs: async () => {},
        onSaveByokCredential: async () => {},
        onDeleteByokCredential: async () => {},
      }),
    );

    assert.match(settingsHtml, />Refresh Models<\/button>/);
    assert.match(settingsHtml, /installed/);
    assert.match(settingsHtml, /protocolCompatible/);
    assert.match(settingsHtml, /authenticated/);
    assert.match(settingsHtml, /usable/);
    assert.match(settingsHtml, /discovery: live/);
    assert.match(settingsHtml, /discovery: fallback/);
    assert.match(settingsHtml, /not installed/);
    assert.match(settingsHtml, /sign in required/);
  });
});
