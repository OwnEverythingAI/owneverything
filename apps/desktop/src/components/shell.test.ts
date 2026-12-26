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
  ThreadRecord,
  ThreadSummary,
  ThreadTurn,
  WorkspaceRepositoryWithCheckout,
} from "../types.ts";
import { AppViewport, formatOAuthHost } from "./AppViewport.tsx";
import { MoveToCloudModal } from "../MoveToCloudModal.tsx";
import { AutomationsView } from "./AutomationsView.tsx";
import { ContextRail } from "./ContextRail.tsx";
import {
  PairWorkspaceModal,
  validateWorkspaceUrlInput,
} from "./PairWorkspaceModal.tsx";
import { Rail } from "./Rail.tsx";
import { SearchPalette } from "./SearchPalette.tsx";
import {
  Sidebar,
  buildSidebarSections,
  buildWorkspaceOptions,
  getExplicitProjectGroupForThread,
  getExplicitProjectLabelForThread,
  isHiddenLegacyEmptyThread,
  type SidebarWorkspaceOption,
} from "./Sidebar.tsx";
import { SettingsView } from "./SettingsView.tsx";
import {
  SuggestedSubthreadsCard,
  ThreadCanvas,
  type ThreadCanvasProps,
} from "./ThreadCanvas.tsx";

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
  it("offers a whole-workspace move from local Projects and resumes completed imports without credentials", () => {
    const pending = {
      ok: true, pairingRequired: true, workspaceUrl: "https://work.example.org",
      workspaceId: "work", organizationId: "org_work",
    } as const;
    const viewport = (activeWorkspaceId: string, localStatus: LocalModeStatus, module: string) =>
      renderToStaticMarkup(createElement(AppViewport, {
        inTauri: true, activeWorkspaceId, localStatus, activeAppRoute: { module },
        localStartBusy: false, oauthFlow: null,
        onBoundsChange: () => {}, onLaunchOAuth: () => {}, onCancelOAuth: () => {},
        onPasteTokenManually: () => {}, onStartLocal: () => {}, onOpenMoveToCloud: () => {},
      }));
    assert.match(viewport("local", RUNNING_LOCAL, "projects"), /Bring in a teammate/);
    assert.doesNotMatch(viewport("local", RUNNING_LOCAL, "home"), /Bring in a teammate/);
    assert.doesNotMatch(viewport("remote", RUNNING_LOCAL, "projects"), /Bring in a teammate/);
    assert.match(viewport("local", { ...STOPPED_LOCAL, pendingCloudPairing: pending }, "home"), /Finish Cloud pairing/);

    const modal = (resume: boolean, unconfirmedUrl: string | null = null) => renderToStaticMarkup(createElement(MoveToCloudModal, {
      open: true, inTauri: true, pending: resume ? pending : null,
      unconfirmedUrl, onPairExisting: () => {},
      onClose: () => {}, onRefresh: async () => {}, onCompleted: async () => {},
    }));
    assert.match(modal(false), /entire local workspace/);
    assert.match(modal(false), /Continue in browser/);
    assert.doesNotMatch(modal(false), /<input|password|cookie/i);
    assert.match(modal(true), /https:\/\/work\.example\.org/);
    assert.match(modal(true), /Finish pairing/);
    assert.doesNotMatch(modal(true), /Continue in browser/);
    const uncertain = modal(false, pending.workspaceUrl);
    assert.match(uncertain, /Check your Cloud import/);
    assert.match(uncertain, /Pair existing workspace/);
    assert.doesNotMatch(uncertain, /was imported|Continue in browser/);
  });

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
      /<button[^>]*aria-label="Attach folder or option"[^>]*disabled=""/,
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
    assert.match(canvasSource, /Local repos &amp; folders|Local repos & folders/);
    assert.match(canvasSource, /Business data only/);
    assert.doesNotMatch(canvasSource, /Resolves to/);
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

describe("M2B + M3C Multi-Repo & Explicit Subthreads Shell", () => {
  const repoOe: WorkspaceRepositoryWithCheckout = {
    repository: {
      id: "repo_oe",
      workspaceConnectionId: "ws_north",
      kind: "git",
      name: "owneverything",
      shortTag: "oe",
      normalizedRemoteUrl: "github.com/acme/owneverything",
      scmHost: "github.com",
      externalRepoFullName: "acme/owneverything",
      externalRepoId: null,
      archivedAt: null,
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
    },
    checkouts: [
      {
        id: "chk_oe",
        repositoryId: "repo_oe",
        workspaceConnectionId: "ws_north",
        memberId: "mem_1",
        canonicalPath: "/Users/dev/code/owneverything",
        grantRef: "grant_oe",
        isPrimaryCheckout: true,
        validationState: "valid",
        detectedRemoteUrl: "https://github.com/acme/owneverything.git",
        currentBranch: "main",
        headSha: "1112223",
        dirtyFileCount: 0,
        activeWorktreeCount: 1,
        lastInspectedAt: "2026-12-19T00:00:00.000Z",
        createdAt: "2026-12-18T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
    ],
    activeCheckout: {
      id: "chk_oe",
      repositoryId: "repo_oe",
      workspaceConnectionId: "ws_north",
      memberId: "mem_1",
      canonicalPath: "/Users/dev/code/owneverything",
      grantRef: "grant_oe",
      isPrimaryCheckout: true,
      validationState: "valid",
      detectedRemoteUrl: "https://github.com/acme/owneverything.git",
      currentBranch: "main",
      headSha: "1112223",
      dirtyFileCount: 0,
      activeWorktreeCount: 1,
      lastInspectedAt: "2026-12-19T00:00:00.000Z",
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
    },
  };

  const repoCloud: WorkspaceRepositoryWithCheckout = {
    repository: {
      id: "repo_cloud",
      workspaceConnectionId: "ws_north",
      kind: "folder",
      name: "owneverything-cloud",
      shortTag: "cloud",
      normalizedRemoteUrl: null,
      scmHost: null,
      externalRepoFullName: null,
      externalRepoId: null,
      archivedAt: null,
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
    },
    checkouts: [
      {
        id: "chk_cloud",
        repositoryId: "repo_cloud",
        workspaceConnectionId: "ws_north",
        memberId: "mem_1",
        canonicalPath: "/Users/dev/docs/cloud-notes",
        grantRef: "grant_cloud",
        isPrimaryCheckout: true,
        validationState: "valid",
        detectedRemoteUrl: null,
        currentBranch: null,
        headSha: null,
        dirtyFileCount: 0,
        activeWorktreeCount: 0,
        lastInspectedAt: null,
        createdAt: "2026-12-18T00:00:00.000Z",
        updatedAt: "2026-12-18T00:00:00.000Z",
      },
    ],
    activeCheckout: null,
  };

  function makeShellThread(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
    return {
      id: "th_shell_1",
      title: "Shell test thread",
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
      environmentConfig: {},
      originKind: "user",
      originRef: null,
      scheduleId: null,
      scheduleRunId: null,
      agentRunId: null,
      threadKey: null,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T12:00:00.000Z",
      status: "idle",
      activeTurnId: null,
      providerId: "claude",
      model: null,
      lastSeq: 2,
      lastReadSeq: 2,
      unreadCount: 0,
      pendingInteractionCount: 0,
      queuedInputCount: 0,
      hasTurns: true,
      ...overrides,
    };
  }

  it("Sidebar renders .repo-badge, Recent/Repo/Project groups (ignoring incidental referenced records in Project), Needs you tab, and Settings Repos & folders subnav", () => {
    const leadParent = makeShellThread({
      id: "th_lead_1",
      title: "Coordinate multi-repo OAuth",
      isLead: true,
      environmentKind: "workspace-only",
      environmentRoots: [
        {
          id: "root_ref_cloud",
          revisionId: "rev_lead_1",
          threadId: "th_lead_1",
          repositoryId: "repo_cloud",
          checkoutId: "chk_cloud",
          role: "reference",
          access: "ro",
          resolvedRootPath: "/Users/dev/docs/cloud-notes",
          repoRootPath: "/Users/dev/docs/cloud-notes",
          worktreePath: null,
          worktreeBranch: null,
          baseRef: null,
          managedWorktree: false,
          worktreeRemovedAt: null,
        },
      ],
      childCount: 1,
    });
    const childWaiting = makeShellThread({
      id: "th_child_wait",
      parentThreadId: "th_lead_1",
      title: "Implement token refresh",
      status: "waiting_interaction",
      pendingInteractionCount: 1,
      environmentKind: "git-worktree",
      executionPolicy: {
        ...makeShellThread().executionPolicy,
        capabilityProfile: "code-execution",
      },
      environmentConfig: {
        repositoryId: "repo_oe",
        cwd: "/wt/oauth",
      },
      environmentRoots: [
        {
          id: "root_prim_oe",
          revisionId: "rev_child_1",
          threadId: "th_child_wait",
          repositoryId: "repo_oe",
          checkoutId: "chk_oe",
          role: "primary",
          access: "rw",
          resolvedRootPath: "/wt/oauth",
          repoRootPath: "/Users/dev/code/owneverything",
          worktreePath: "/wt/oauth",
          worktreeBranch: "wt/oauth",
          baseRef: "main",
          managedWorktree: true,
          worktreeRemovedAt: null,
        },
      ],
    });
    const incidentalReadThread = makeShellThread({
      id: "th_incidental",
      title: "Weekly ops summary",
    });
    const explicitProjectThread = makeShellThread({
      id: "th_explicit",
      title: "Ship billing v2",
      environmentKind: "granted-folder",
      environmentConfig: { repositoryId: "repo_oe" },
    });
    const zeroPrimaryRefThread = makeShellThread({
      id: "th_zero_ref",
      title: "Review cloud architecture",
      environmentKind: "granted-folder",
      executionPolicy: {
        ...makeShellThread().executionPolicy,
        capabilityProfile: "folder-read",
      },
      environmentConfig: { zeroPrimary: true, cwd: "" },
      environmentRoots: [
        {
          id: "root_zero_ref",
          revisionId: "rev_zero_1",
          threadId: "th_zero_ref",
          repositoryId: "repo_cloud",
          checkoutId: "chk_cloud",
          role: "reference",
          access: "ro",
          resolvedRootPath: "/Users/dev/docs/cloud-notes",
          repoRootPath: "/Users/dev/docs/cloud-notes",
          worktreePath: null,
          worktreeBranch: null,
          baseRef: null,
          managedWorktree: false,
          worktreeRemovedAt: null,
        },
      ],
    });

    const recordsByThread: Record<string, readonly ThreadRecord[]> = {
      [incidentalReadThread.id]: [
        {
          threadId: incidentalReadThread.id,
          workspaceId: "ws_north",
          module: "projects",
          entity: "project",
          recordId: "proj_hidden",
          label: "Incidental Ref Project",
          linkRole: "referenced",
          createdAt: "2026-12-19T00:00:00.000Z",
        },
      ],
      [explicitProjectThread.id]: [
        {
          threadId: explicitProjectThread.id,
          workspaceId: "ws_north",
          module: "projects",
          entity: "project",
          recordId: "proj_billing",
          label: "Billing V2",
          linkRole: "primary",
          createdAt: "2026-12-19T00:00:00.000Z",
        },
      ],
    };

    assert.equal(
      getExplicitProjectLabelForThread(
        recordsByThread[incidentalReadThread.id],
      ),
      null,
      "Incidental linkRole='referenced' records must NOT group a thread under a Project",
    );
    assert.equal(
      getExplicitProjectLabelForThread(
        recordsByThread[explicitProjectThread.id],
      ),
      "Billing V2",
    );

    const projectSections = buildSidebarSections({
      filterMode: "all",
      threads: [leadParent, childWaiting, incidentalReadThread, explicitProjectThread],
      groupMode: "project",
      workspaceRepositories: [repoOe, repoCloud],
      recordsByThread,
      nowMs: Date.parse("2026-12-19T15:00:00.000Z"),
    }).sections;
    assert.ok(
      projectSections.some((s) => s.heading === "Billing V2"),
      "Explicit primary/linked project section must appear",
    );
    assert.equal(
      projectSections.some((s) => s.heading === "Incidental Ref Project"),
      false,
      "Referenced project must NOT appear as a Project section",
    );
    const noProjectSection = projectSections.find((s) => s.heading === "No project");
    assert.ok(
      noProjectSection?.items.some((t) => t.id === incidentalReadThread.id),
      "Thread with only referenced records belongs under No project",
    );

    // Task-only threads share a single "Linked tasks" section rather than creating per-task Project groups
    const taskOnlyA = makeShellThread({ id: "th_task_only_a", title: "Task A work" });
    const taskOnlyB = makeShellThread({ id: "th_task_only_b", title: "Task B work" });
    const taskOnlySections = buildSidebarSections({
      filterMode: "all",
      threads: [explicitProjectThread, taskOnlyA, taskOnlyB],
      groupMode: "project",
      workspaceRepositories: [repoOe, repoCloud],
      recordsByThread: {
        ...recordsByThread,
        [taskOnlyA.id]: [
          {
            threadId: taskOnlyA.id,
            workspaceId: "ws_1",
            module: "projects",
            entity: "task",
            recordId: "task_1",
            label: "CLOUD-10",
            linkRole: "linked",
            createdAt: "2026-12-19T00:00:00.000Z",
          },
        ],
        [taskOnlyB.id]: [
          {
            threadId: taskOnlyB.id,
            workspaceId: "ws_1",
            module: "projects",
            entity: "task",
            recordId: "task_2",
            label: "CLOUD-11",
            linkRole: "primary",
            createdAt: "2026-12-19T00:00:00.000Z",
          },
        ],
      },
      nowMs: Date.parse("2026-12-19T15:00:00.000Z"),
    }).sections;
    assert.equal(
      taskOnlySections.some((s) => s.heading === "CLOUD-10" || s.heading === "CLOUD-11"),
      false,
      "Individual task labels must not become Project group headings",
    );
    const linkedTasksSection = taskOnlySections.find(
      (s) => s.heading === "Linked tasks",
    );
    assert.deepEqual(
      linkedTasksSection?.items.map((t) => t.id).sort(),
      [taskOnlyA.id, taskOnlyB.id].sort(),
    );

    const repoSections = buildSidebarSections({
      filterMode: "all",
      threads: [leadParent, incidentalReadThread, explicitProjectThread],
      groupMode: "repo",
      workspaceRepositories: [repoOe, repoCloud],
      recordsByThread,
      nowMs: Date.parse("2026-12-19T15:00:00.000Z"),
    }).sections;
    assert.ok(repoSections.some((s) => s.heading === "Pinned"));
    assert.ok(repoSections.some((s) => s.heading === "owneverything"));
    assert.ok(repoSections.some((s) => s.heading === "Workspace only"));

    // Cold-boot Project grouping works solely from thread.explicitRecords without recordsByThread
    const coldBootProjectThread = makeShellThread({
      id: "th_cold_proj",
      title: "Cold boot project thread",
      explicitRecords: [
        {
          threadId: "th_cold_proj",
          workspaceId: "ws_north",
          module: "projects",
          entity: "project",
          recordId: "proj_cold",
          label: "Cold Boot Project",
          linkRole: "primary",
          createdAt: "2026-12-19T00:00:00.000Z",
        },
      ],
    });
    const coldBootSections = buildSidebarSections({
      filterMode: "all",
      threads: [leadParent, coldBootProjectThread],
      groupMode: "project",
      workspaceRepositories: [repoOe, repoCloud],
      recordsByThread: {},
      nowMs: Date.parse("2026-12-19T15:00:00.000Z"),
    }).sections;
    assert.ok(coldBootSections.some((s) => s.heading === "Pinned"));
    assert.ok(coldBootSections.some((s) => s.heading === "Cold Boot Project"));

    const sidebarHtml = renderToStaticMarkup(
      createElement(Sidebar, {
        activeInlineView: "threads",
        workspaces: SAMPLE_WORKSPACES,
        activeWorkspaceId: "ws_north",
        localStatus: STOPPED_LOCAL,
        threads: [leadParent, childWaiting, explicitProjectThread, zeroPrimaryRefThread],
        activeThreadId: leadParent.id,
        workspaceRepositories: [repoOe, repoCloud],
        recordsByThread,
        groupMode: "recent",
        onChangeGroupMode: () => {},
        onOpenReposSettings: () => {},
        onCreateThread: () => {},
        onSelectThread: () => {},
        onArchiveThread: () => {},
      }),
    );
    assert.match(sidebarHtml, /aria-label="Workspace list options"/);
    assert.match(sidebarHtml, /Needs you \(1\)/);
    assert.match(sidebarHtml, /Pinned/);
    assert.match(sidebarHtml, /class="kc\b/);
    assert.match(sidebarHtml, /class="kids"/);
    assert.match(sidebarHtml, /cloud<span class="k">ro<\/span>/);

    const settingsSidebarHtml = renderToStaticMarkup(
      createElement(Sidebar, {
        activeInlineView: "settings",
        workspaces: SAMPLE_WORKSPACES,
        activeWorkspaceId: "ws_north",
        localStatus: STOPPED_LOCAL,
        threads: [],
        activeThreadId: null,
        subNavIndex: 1,
        onCreateThread: () => {},
        onSelectThread: () => {},
        onArchiveThread: () => {},
      }),
    );
    assert.match(settingsSidebarHtml, /Repos &amp; folders/);
  });

  it("ThreadCanvas renders Workspace-only new-thread empty state, topbar child breadcrumb + Lead + .pchip, and removes grantedFolders[0] fallback", () => {
    const emptyDraftHtml = renderToStaticMarkup(
      createElement(ThreadCanvas, {
        workspaceName: "Northstar Studio",
        workspaceId: "ws_north",
        composeMode: "draft",
        thread: null,
        workspaceRepositories: [repoOe, repoCloud],
        rememberedDefaults: {
          workspaceConnectionId: "ws_north",
          memberId: "mem_1",
          connectionGeneration: 1,
          providerId: "claude",
          model: null,
          effort: null,
          environmentKind: "workspace-only",
          folderPath: null,
          preferWorktree: true,
          localApprovalMode: "standard",
          autoAcceptEditsOptIn: false,
          environmentSelection: {
            mode: "repos",
            primaryRepositoryId: "repo_oe",
            worktree: true,
            referenceRepositoryIds: ["repo_cloud"],
          },
          updatedAt: "2026-12-19T00:00:00.000Z",
        },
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
        providerHealthById: {},
        grantedFolders: ["/Users/dev/code/should-never-preselect"],
        operationsByKey: {},
        onToggleContextRail: () => {},
        onCreateThread: async () => {},
        onSendTurn: async () => {},
        onEnqueueFollowUp: async () => {},
        onAddGrantedFolder: async () => null,
        onInspectGitRepo: async () => ({
          isGitRepo: true,
          repoRoot: "/Users/dev/code/owneverything",
          currentBranch: "main",
          headSha: "1112223",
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
      }),
    );
    assert.match(emptyDraftHtml, /New thread in Northstar Studio/);
    assert.match(
      emptyDraftHtml,
      /Starts with Business data only — switch environments below anytime\./,
    );
    assert.match(emptyDraftHtml, /last used/);
    assert.match(emptyDraftHtml, /Choose environment…/);
    assert.match(emptyDraftHtml, /class="meta-trigger"[^>]*aria-label="Thread environment"/);
    assert.match(emptyDraftHtml, /Business data only/);
    assert.doesNotMatch(
      emptyDraftHtml,
      /should-never-preselect/,
      "Draft composer must NEVER silently preselect grantedFolders[0]",
    );

    const parentThread = makeShellThread({
      id: "th_lead_top",
      title: "Roll out Billing V2",
      isLead: true,
    });
    const childThread = makeShellThread({
      id: "th_child_top",
      parentThreadId: "th_lead_top",
      title: "Fix Stripe webhook",
      environmentKind: "git-worktree",
      executionPolicy: {
        ...makeShellThread().executionPolicy,
        capabilityProfile: "code-execution",
      },
      environmentConfig: { repositoryId: "repo_oe", branch: "wt/stripe" },
    });

    const childTopbarHtml = renderToStaticMarkup(
      createElement(ThreadCanvas, {
        workspaceName: "Northstar Studio",
        workspaceId: "ws_north",
        composeMode: "thread",
        thread: childThread,
        parentThread,
        workspaceRepositories: [repoOe],
        panelHasChanges: true,
        panelRepoCount: 1,
        messages: [],
        turns: [],
        streamingDelta: null,
        interactions: [],
        queuedInputs: [],
        records: [
          {
            threadId: childThread.id,
            workspaceId: "ws_north",
            module: "projects",
            entity: "task",
            recordId: "task_1",
            label: "OE-42 Webhook retry",
            linkRole: "primary",
            createdAt: "2026-12-19T00:00:00.000Z",
          },
        ],
        toolExecutions: [],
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
            supportedApprovalModes: ["standard", "accept-edits", "full-access"],
            shellSandboxEnforced: true,
            streaming: true,
            durableResume: true,
            cooperativeInterrupt: true,
            steerWhileRunning: true,
            compaction: false,
            supportsMcpHttp: true,
          },
        ],
        providerHealthById: {},
        grantedFolders: [],
        operationsByKey: {},
        onToggleContextRail: () => {},
        onCreateThread: async () => {},
        onSendTurn: async () => {},
        onEnqueueFollowUp: async () => {},
        onAddGrantedFolder: async () => null,
        onInspectGitRepo: async () => ({
          isGitRepo: true,
          repoRoot: "/Users/dev/code/owneverything",
          currentBranch: "main",
          headSha: "1112223",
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
      }),
    );
    assert.match(childTopbarHtml, /Roll out Billing V2/);
    assert.match(childTopbarHtml, /Fix Stripe webhook/);
    assert.match(childTopbarHtml, /class="tchip"/);
    assert.match(childTopbarHtml, /OE-42 Webhook retry/);
    assert.match(childTopbarHtml, /class="pchip"/);
    assert.match(childTopbarHtml, /Changes/);

    const canvasSource = fs.readFileSync(
      path.join(
        path.dirname(new URL(import.meta.url).pathname),
        "ThreadCanvas.tsx",
      ),
      "utf8",
    );
    assert.equal(
      canvasSource.includes("grantedFolders[0]"),
      false,
      "ThreadCanvas.tsx must never reference grantedFolders[0]",
    );
    assert.match(
      canvasSource,
      /Codex's OS sandbox prevents writes outside your writable repos\/worktrees and protects attached \.git directories \(with temp-dir and Full-access escalation caveats\)\./,
    );
    assert.match(
      canvasSource,
      /runs shell commands as your OS user, so treat read-only here as a guardrail and not a sandbox\./,
    );

    // Astra #8: SuggestedSubthreadsCard displays full normalized prompt, Direct checkout warning, and blocks full-access
    const sugHtml = renderToStaticMarkup(
      createElement(SuggestedSubthreadsCard, {
        cardKey: "sug_astra8",
        parentThread: makeShellThread({ id: "th_lead_s", isLead: true }),
        suggestions: [
          {
            id: "s1",
            title: "Patch gateway",
            description: "Summary only",
            prompt: "Edit packages/gateway/src/auth.ts and run tests",
            repositoryId: "repo_oe",
            useWorktree: false,
            localApprovalMode: "full-access",
          },
        ],
        workspaceRepositories: [repoOe, repoCloud],
        childThreads: [],
        onSpawnChildBatch: async () => ({} as never),
      }),
    );
    assert.match(sugHtml, /Prompt:/);
    assert.match(sugHtml, /Edit packages\/gateway\/src\/auth\.ts and run tests/);
    assert.match(sugHtml, /Direct checkout/);
    assert.match(sugHtml, /full-access blocked/);

    // Gate: non-Lead / child threads never parse coordinator JSON blocks as cards
    const nonLeadWithFenceHtml = renderToStaticMarkup(
      createElement(ThreadCanvas, {
        workspaceName: "Northstar Studio",
        workspaceId: "ws_north",
        composeMode: "thread",
        thread: makeShellThread({ id: "th_nonlead", isLead: false }),
        messages: [
          {
            id: "m_fence",
            threadId: "th_nonlead",
            turnId: "t_1",
            role: "assistant",
            content: {
              text: "```oe-subthreads\n[{\"title\":\"Sneaky\",\"description\":\"Should stay code\"}]\n```",
            },
            attachments: [],
            blobPath: null,
            seq: 1,
            finalized: true,
            createdAt: "2026-12-19T00:00:00.000Z",
            updatedAt: "2026-12-19T00:00:00.000Z",
          },
        ],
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
        providerHealthById: {},
        grantedFolders: [],
        operationsByKey: {},
        onToggleContextRail: () => {},
        onCreateThread: async () => {},
        onSendTurn: async () => {},
        onEnqueueFollowUp: async () => {},
        onAddGrantedFolder: async () => null,
        onInspectGitRepo: async () => ({
          isGitRepo: true,
          repoRoot: "/Users/dev/code/owneverything",
          currentBranch: "main",
          headSha: "1112223",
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
        onStageAttachment: async () => ({ threadId: "th_nonlead" }),
        onRemoveStagedAttachment: async () => {},
        onOpenExternalUrl: () => {},
        onOpenRecord: () => {},
      }),
    );
    assert.doesNotMatch(nonLeadWithFenceHtml, /Suggested subthreads/);
  });

  it("ContextRail renders Subthreads/Changes/Context tabs, bubbled child approvals, Peek drawer, and responsive <940px styles", () => {
    const leadThread = makeShellThread({
      id: "th_lead_ctx",
      title: "Ship multi-repo feature",
      isLead: true,
      environmentKind: "workspace-only",
      environmentRoots: [
        {
          id: "root_ref_1",
          revisionId: "rev_ctx_1",
          threadId: "th_lead_ctx",
          repositoryId: "repo_cloud",
          checkoutId: "chk_cloud",
          role: "reference",
          access: "ro",
          resolvedRootPath: "/Users/dev/docs/cloud-notes",
          repoRootPath: "/Users/dev/docs/cloud-notes",
          worktreePath: null,
          worktreeBranch: null,
          baseRef: null,
          managedWorktree: false,
          worktreeRemovedAt: null,
        },
      ],
    });
    const childOne = makeShellThread({
      id: "th_child_ctx",
      parentThreadId: "th_lead_ctx",
      title: "Patch backend auth",
      status: "waiting_interaction",
      pendingInteractionCount: 1,
      environmentKind: "git-worktree",
      executionPolicy: {
        ...makeShellThread().executionPolicy,
        capabilityProfile: "code-execution",
      },
      environmentConfig: { repositoryId: "repo_oe", branch: "wt/auth" },
    });

    const subsHtml = renderToStaticMarkup(
      createElement(ContextRail, {
        open: true,
        thread: leadThread,
        childThreads: [childOne],
        workspaceRepositories: [repoOe, repoCloud],
        records: [],
        interactions: [],
        interactionsByThread: {
          [childOne.id]: [
            {
              id: "ix_child_1",
              threadId: childOne.id,
              turnId: null,
              kind: "provider_permission",
              status: "pending",
              title: "Run database migration",
              payload: { command: "npx prisma migrate dev" },
              resolution: null,
              createdAt: "2026-12-19T01:00:00.000Z",
              resolvedAt: null,
            },
          ],
        },
        activeTab: "subs",
        onSpawnChildThread: async () => {},
        onOpenRecord: () => {},
      }),
    );
    assert.match(subsHtml, /class="ptabs"/);
    assert.match(subsHtml, /Subthreads/);
    assert.match(subsHtml, /\+ New subthread/);
    assert.match(subsHtml, /Changes/);
    assert.match(subsHtml, /Context/);
    assert.match(subsHtml, /Needs you · 1/);
    assert.match(subsHtml, /Patch backend auth/);

    // Bubbled waiting child appears in Context -> Waiting on you even before child interactions load
    const unloadedWaitingContextHtml = renderToStaticMarkup(
      createElement(ContextRail, {
        open: true,
        thread: leadThread,
        childThreads: [childOne],
        workspaceRepositories: [repoOe, repoCloud],
        records: [],
        interactions: [],
        interactionsByThread: {},
        activeTab: "context",
        onOpenRecord: () => {},
      }),
    );
    assert.match(unloadedWaitingContextHtml, /Waiting on you/);
    assert.match(unloadedWaitingContextHtml, /Patch backend auth/);
    assert.match(unloadedWaitingContextHtml, /↳ subthread/);

    // Peek renders user_question + workspace_approval_link with dedicated controls (not generic Approve/Deny)
    const peekQuestionHtml = renderToStaticMarkup(
      createElement(ContextRail, {
        open: true,
        thread: leadThread,
        childThreads: [childOne],
        workspaceRepositories: [repoOe, repoCloud],
        records: [],
        interactions: [],
        interactionsByThread: {
          [childOne.id]: [
            {
              id: "ix_q1",
              threadId: childOne.id,
              turnId: null,
              kind: "user_question",
              status: "pending",
              title: "Choose environment",
              payload: { prompt: "Target staging or prod?", options: ["Staging", "Prod"] },
              resolution: null,
              createdAt: "2026-12-19T01:00:00.000Z",
              resolvedAt: null,
            },
            {
              id: "ix_wa1",
              threadId: childOne.id,
              turnId: null,
              kind: "workspace_approval_link",
              status: "pending",
              title: "Publish release",
              payload: { workspaceId: "ws_north", approvalId: "apr_1", action: "release.publish", riskTier: "high" },
              resolution: null,
              createdAt: "2026-12-19T01:00:00.000Z",
              resolvedAt: null,
            },
          ],
        },
        activeTab: "context",
        peekThreadId: childOne.id,
        onOpenApprovalInApp: () => {},
        onResolveChildInteraction: async () => {},
        onOpenRecord: () => {},
      }),
    );
    assert.match(peekQuestionHtml, /Target staging or prod\?/);
    assert.match(peekQuestionHtml, /Send answer/);
    assert.match(peekQuestionHtml, /Open in Workspace App/);

    const peekAndContextHtml = renderToStaticMarkup(
      createElement(ContextRail, {
        open: true,
        thread: leadThread,
        childThreads: [childOne],
        workspaceRepositories: [repoOe, repoCloud],
        records: [],
        interactions: [],
        interactionsByThread: {
          [childOne.id]: [
            {
              id: "ix_child_1",
              threadId: childOne.id,
              turnId: null,
              kind: "provider_permission",
              status: "pending",
              title: "Run database migration",
              payload: { command: "npx prisma migrate dev" },
              resolution: null,
              createdAt: "2026-12-19T01:00:00.000Z",
              resolvedAt: null,
            },
          ],
        },
        messagesByThread: {
          [childOne.id]: [
            {
              id: "msg_c1",
              threadId: childOne.id,
              turnId: null,
              seq: 1,
              role: "assistant",
              content: { text: "Prepared the auth migration." },
              attachments: [],
              blobPath: null,
              finalized: true,
              createdAt: "2026-12-19T01:00:00.000Z",
              updatedAt: "2026-12-19T01:00:00.000Z",
            },
          ],
        },
        activeTab: "context",
        peekThreadId: childOne.id,
        onOpenPeek: () => {},
        onClosePeek: () => {},
        onSelectThread: () => {},
        onResolveChildInteraction: async () => {},
        onOpenRecord: () => {},
      }),
    );
    assert.match(peekAndContextHtml, /Waiting on you/);
    assert.match(peekAndContextHtml, /↳ subthread/);
    assert.match(peekAndContextHtml, /Run database migration/);
    assert.match(peekAndContextHtml, /class="peek\b/);
    assert.match(peekAndContextHtml, /Prepared the auth migration\./);
    assert.match(peekAndContextHtml, /Approve once/);
    assert.match(peekAndContextHtml, /Open full thread/);

    const cssSource = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "../styles.css"),
      "utf8",
    );
    assert.match(cssSource, /@media\s*\(max-width:\s*939px\)/);
    assert.match(cssSource, /var\(--shadow-panel\)/);
  });

  it("SettingsView subNavIndex=1 renders Repos & folders, gh clone CTA, legacy adoption banner, and SearchPalette shows active workspace scope", () => {
    const settingsReposHtml = renderToStaticMarkup(
      createElement(SettingsView, {
        inTauri: true,
        subNavIndex: 1,
        localStatus: STOPPED_LOCAL,
        sidecarStatus: null,
        activeWorkspaceId: "ws_north",
        activeWorkspaceName: "Northstar Studio",
        workspaces: [],
        connections: [],
        providers: [],
        providerHealthById: {},
        providerUsageById: {},
        grantedFolders: [],
        workspaceRepositories: [repoOe, repoCloud],
        rememberedDefaults: {
          workspaceConnectionId: "ws_north",
          memberId: "mem_1",
          connectionGeneration: 1,
          providerId: "claude",
          model: null,
          effort: null,
          environmentKind: "workspace-only",
          folderPath: null,
          preferWorktree: true,
          localApprovalMode: "standard",
          autoAcceptEditsOptIn: false,
          environmentSelection: {
            mode: "repos",
            primaryRepositoryId: "repo_oe",
            worktree: true,
            referenceRepositoryIds: ["repo_cloud"],
          },
          updatedAt: "2026-12-19T00:00:00.000Z",
        },
        ghProbeResult: {
          installed: true,
          authenticated: true,
          username: "dev",
        },
        legacyGlobalFolders: ["/Users/dev/legacy-repo"],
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
        onAddLocalRepo: async () => {},
        onUpdateRepo: async () => {},
        onRemoveCheckout: async () => {},
        onGhList: async () => [],
        onGhClone: async () => {},
        onAdoptLegacyFolder: async () => {},
        onDismissLegacyAdoption: () => {},
        onSaveProviderOverrides: async (o) => o,
        onProbeProviders: async () => {},
        onRefreshUsage: async () => {},
        onRefreshDeviceGrants: async () => {},
        onGrantDeviceExecution: async () => {},
        onRevokeDeviceExecution: async () => {},
        onSaveNotificationPrefs: async () => {},
        onSaveByokCredential: async () => {},
        onDeleteByokCredential: async () => {},
      }),
    );
    assert.match(settingsReposHtml, /class="rl"/);
    assert.match(settingsReposHtml, /remote detected/);
    assert.match(settingsReposHtml, /Folder · no Git/);
    assert.match(settingsReposHtml, /Remove checkout/);
    assert.match(settingsReposHtml, /Add local folder/);
    assert.match(settingsReposHtml, /Clone with gh/);
    assert.match(settingsReposHtml, /Existing device folders/);
    assert.match(settingsReposHtml, /\/Users\/dev\/legacy-repo/);
    assert.match(settingsReposHtml, /last-used|last used/);

    const repoMissingCheckout: WorkspaceRepositoryWithCheckout = {
      ...repoOe,
      checkouts: [
        {
          ...repoOe.checkouts[0]!,
          validationState: "missing",
        },
      ],
      activeCheckout: {
        ...repoOe.activeCheckout!,
        validationState: "missing",
      },
    };
    const settingsMissingHtml = renderToStaticMarkup(
      createElement(SettingsView, {
        inTauri: true,
        subNavIndex: 1,
        localStatus: STOPPED_LOCAL,
        sidecarStatus: null,
        activeWorkspaceId: "ws_north",
        activeWorkspaceName: "Northstar Studio",
        workspaces: [],
        connections: [],
        providers: [],
        providerHealthById: {},
        providerUsageById: {},
        grantedFolders: ["/Users/dev/code/owneverything"],
        workspaceRepositories: [repoMissingCheckout],
        githubStatus: {
          workspaceConnectionId: "ws_north",
          available: true,
          mode: "connected",
          connected: true,
          syncEnabled: true,
          installation: {
            id: "inst_1",
            githubInstallationId: "12345",
            accountLogin: "acme",
            accountType: "Organization",
            repositorySelection: "selected",
            suspendedAt: null,
            version: 1,
          },
          repositories: [
            {
              id: "ghr_active",
              owner: "acme",
              name: "repo-from-active-inst",
              fullName: "acme/repo-from-active-inst",
              enabled: true,
              autoLink: true,
              installationId: "inst_disc",
              externalId: "ext_active",
              version: 1,
              matchedLocalRepositoryId: null,
              matchedLocalCheckoutPath: null,
              cloneUrlHttps: "https://github.com/acme/repo-from-active-inst.git",
            },
            {
              id: "ghr_other",
              owner: "other-org",
              name: "repo-from-other-inst",
              fullName: "other-org/repo-from-other-inst",
              enabled: true,
              autoLink: true,
              installationId: "inst_other",
              externalId: "ext_other",
              version: 1,
              matchedLocalRepositoryId: null,
              matchedLocalCheckoutPath: null,
              cloneUrlHttps: "https://github.com/other-org/repo-from-other-inst.git",
            },
            {
              id: "ghr_legacy",
              owner: "acme",
              name: "legacy-null-inst",
              fullName: "acme/legacy-null-inst",
              enabled: false,
              autoLink: false,
              installationId: null,
              externalId: "ext_legacy",
              version: 1,
              matchedLocalRepositoryId: null,
              matchedLocalCheckoutPath: null,
              cloneUrlHttps: "https://github.com/acme/legacy-null-inst.git",
            },
          ],
          message: null,
        },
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
        onDiscoverGitHub: async () => {},
        onSaveProviderOverrides: async (o) => o,
        onProbeProviders: async () => {},
        onRefreshUsage: async () => {},
        onRefreshDeviceGrants: async () => {},
        onGrantDeviceExecution: async () => {},
        onRevokeDeviceExecution: async () => {},
        onSaveNotificationPrefs: async () => {},
        onSaveByokCredential: async () => {},
        onDeleteByokCredential: async () => {},
      }),
    );
    assert.match(settingsMissingHtml, /Missing on disk/);
    assert.match(settingsMissingHtml, /Discover repos/);
    assert.doesNotMatch(
      settingsMissingHtml,
      /Granted Local Folders/,
      "Redundant Granted Local Folders card must stay hidden when all grants back active checkouts",
    );

    const searchHtml = renderToStaticMarkup(
      createElement(SearchPalette, {
        open: true,
        query: "",
        results: [],
        searching: false,
        activeWorkspaceName: "Northstar Studio",
        workspacesById: {},
        onSearch: () => {},
        onSelectHit: () => {},
        onClose: () => {},
      }),
    );
    assert.match(searchHtml, /Search threads in Northstar Studio/);
  });

  it("Final Polish: Sidebar hooks precede early return, SettingsView renders discoveredRepositories + Load more, SuggestedSubthreadsCard shows baseRef & Reference only (0 primary), non-Lead threads allow + New subthread, and ENVIRONMENT_CHANGED shows Retarget", () => {
    // 1. Reviewer 3 Blocking: Sidebar hooks precede `if (activeInlineView === "app")` and transitions render cleanly
    const sidebarSrc = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "Sidebar.tsx"),
      "utf8",
    );
    const appReturnIdx = sidebarSrc.indexOf('if (activeInlineView === "app")');
    assert.ok(appReturnIdx > 0);
    const afterReturnSrc = sidebarSrc.slice(appReturnIdx);
    assert.equal(
      /\buse(Effect|Memo|State|Ref|Callback)\s*\(/.test(afterReturnSrc),
      false,
      "Sidebar must not call React hooks after early return",
    );
    const appHtml = renderToStaticMarkup(
      createElement(Sidebar, {
        activeInlineView: "app",
        workspaces: SAMPLE_WORKSPACES,
        activeWorkspaceId: "ws_north",
        localStatus: STOPPED_LOCAL,
        threads: [],
        activeThreadId: null,
        onCreateThread: () => {},
        onSelectThread: () => {},
        onArchiveThread: () => {},
      }),
    );
    assert.equal(appHtml, "");

    // 2. Astra #5: SettingsView renders discoveredRepositories + Load more pagination
    const discoveredSettingsHtml = renderToStaticMarkup(
      createElement(SettingsView, {
        inTauri: true,
        subNavIndex: 1,
        localStatus: STOPPED_LOCAL,
        sidecarStatus: null,
        activeWorkspaceId: "ws_north",
        activeWorkspaceName: "Northstar Studio",
        workspaces: [],
        connections: [],
        providers: [],
        providerHealthById: {},
        providerUsageById: {},
        grantedFolders: [],
        workspaceRepositories: [],
        githubStatus: {
          workspaceConnectionId: "ws_north",
          available: true,
          mode: "connected",
          connected: true,
          syncEnabled: true,
          installation: {
            id: "inst_disc",
            githubInstallationId: "44",
            accountLogin: "acme",
            accountType: "Organization",
            repositorySelection: "selected",
            suspendedAt: null,
            version: 1,
          },
          repositories: [
            {
              id: "ghr_active",
              owner: "acme",
              name: "repo-from-active-inst",
              fullName: "acme/repo-from-active-inst",
              enabled: true,
              autoLink: true,
              installationId: "inst_disc",
              externalId: "ext_active",
              version: 1,
              matchedLocalRepositoryId: null,
              matchedLocalCheckoutPath: null,
              cloneUrlHttps: "https://github.com/acme/repo-from-active-inst.git",
            },
            {
              id: "ghr_other",
              owner: "other-org",
              name: "repo-from-other-inst",
              fullName: "other-org/repo-from-other-inst",
              enabled: true,
              autoLink: true,
              installationId: "inst_other",
              externalId: "ext_other",
              version: 1,
              matchedLocalRepositoryId: null,
              matchedLocalCheckoutPath: null,
              cloneUrlHttps: "https://github.com/other-org/repo-from-other-inst.git",
            },
            {
              id: "ghr_legacy",
              owner: "acme",
              name: "legacy-null-inst",
              fullName: "acme/legacy-null-inst",
              enabled: false,
              autoLink: false,
              installationId: null,
              externalId: "ext_legacy",
              version: 1,
              matchedLocalRepositoryId: null,
              matchedLocalCheckoutPath: null,
              cloneUrlHttps: "https://github.com/acme/legacy-null-inst.git",
            },
          ],
          discoveredRepositories: [
            {
              externalId: "ext_disc_1",
              owner: "acme",
              name: "discovered-app",
              fullName: "acme/discovered-app",
              defaultBranch: "main",
              isPrivate: true,
              cloneUrlHttps: "https://github.com/acme/discovered-app.git",
              enabled: false,
              matchedLocalRepositoryId: null,
              matchedLocalCheckoutPath: null,
            },
          ],
          nextCursor: "next_cursor_1",
          message: null,
        },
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
        onDiscoverGitHub: async () => {},
        onSelectGitHubRepos: async () => {},
        onSaveProviderOverrides: async (o) => o,
        onProbeProviders: async () => {},
        onRefreshUsage: async () => {},
        onRefreshDeviceGrants: async () => {},
        onGrantDeviceExecution: async () => {},
        onRevokeDeviceExecution: async () => {},
        onSaveNotificationPrefs: async () => {},
        onSaveByokCredential: async () => {},
        onDeleteByokCredential: async () => {},
      }),
    );
    assert.match(discoveredSettingsHtml, /Discovered installation repositories/);
    assert.match(discoveredSettingsHtml, /discovered-app/);
    assert.match(discoveredSettingsHtml, />Load more</);
    assert.match(discoveredSettingsHtml, /repo-from-active-inst/);
    assert.match(discoveredSettingsHtml, /legacy-null-inst/);
    assert.doesNotMatch(
      discoveredSettingsHtml,
      /repo-from-other-inst/,
      "SettingsView must filter out GitHub repositories from another installationId",
    );

    // 3. Astra Additional: SuggestedSubthreadsCard shows baseRef and "Reference only (0 primary)"
    const refOnlySugHtml = renderToStaticMarkup(
      createElement(SuggestedSubthreadsCard, {
        cardKey: "sug_ref_only",
        parentThread: makeShellThread({ id: "th_lead_ref", isLead: true }),
        suggestions: [
          {
            id: "s_wt",
            title: "Patch API",
            description: "Fix endpoint",
            repositoryId: "repo_oe",
            useWorktree: true,
            branchName: "oe/patch-api",
            baseRef: "release/v2",
          },
          {
            id: "s_ref",
            title: "Audit docs",
            description: "Read-only check",
            referenceRepositoryIds: ["repo_cloud"],
          },
        ],
        workspaceRepositories: [repoOe, repoCloud],
        childThreads: [],
        onSpawnChildBatch: async () => ({} as never),
      }),
    );
    assert.match(refOnlySugHtml, /base release\/v2/);
    assert.match(refOnlySugHtml, /Reference only \(0 primary\)/);

    // 4. Fable follow-up + ENVIRONMENT_CHANGED retarget: non-Lead top-level thread renders + New subthread & ENVIRONMENT_CHANGED shows Retarget to current environment
    const regularThread = makeShellThread({
      id: "th_regular_top",
      title: "Top level thread",
      isLead: false,
      activeEnvironmentRevisionId: "rev_new",
    });
    const regularCanvasHtml = renderToStaticMarkup(
      createElement(ThreadCanvas, {
        workspaceName: "Northstar Studio",
        workspaceId: "ws_north",
        composeMode: "thread",
        thread: regularThread,
        messages: [],
        turns: [],
        streamingDelta: null,
        interactions: [],
        queuedInputs: [
          {
            id: "qin_mismatch",
            threadId: regularThread.id,
            position: 0,
            text: "Run follow up",
            attachments: [],
            modelOverride: null,
            originatingEnvironmentRevisionId: "rev_old",
            status: "queued",
            createdAt: "2026-12-19T00:00:00.000Z",
            updatedAt: "2026-12-19T00:00:00.000Z",
          },
        ],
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
        providerHealthById: {},
        grantedFolders: [],
        operationsByKey: {
          [`thread:send:${regularThread.id}`]: {
            busy: false,
            error: "Queued follow-up created under a different environment revision",
            errorCode: "ENVIRONMENT_CHANGED",
          },
        },
        onToggleContextRail: () => {},
        onOpenNewSubthread: () => {},
        onCreateThread: async () => {},
        onSendTurn: async () => {},
        onEnqueueFollowUp: async () => {},
        onAddGrantedFolder: async () => null,
        onInspectGitRepo: async () => ({
          isGitRepo: true,
          repoRoot: "/Users/dev/code/owneverything",
          currentBranch: "main",
          headSha: "1112223",
          isDetached: false,
          dirtyFileCount: 0,
          branches: ["main"],
        }),
        onUpdateThreadEnvironment: async () => {},
        onEditQueuedInput: async () => {},
        onReorderQueuedInput: async () => {},
        onCancelQueuedInput: async () => {},
        onRetargetQueuedInput: async () => {},
        onInterruptTurn: async () => {},
        onResolveInteraction: async () => {},
        onDraftChange: () => {},
        onScrollOffsetChange: () => {},
        onStageAttachment: async () => ({ threadId: regularThread.id }),
        onRemoveStagedAttachment: async () => {},
        onOpenExternalUrl: () => {},
        onOpenRecord: () => {},
      }),
    );
    assert.match(regularCanvasHtml, /aria-label="Thread actions"/);
    assert.match(regularCanvasHtml, /Retarget to current environment/);
    assert.match(regularCanvasHtml, />Cancel</);

    const regularContextHtml = renderToStaticMarkup(
      createElement(ContextRail, {
        open: true,
        thread: regularThread,
        childThreads: [],
        workspaceRepositories: [repoOe, repoCloud],
        records: [],
        interactions: [],
        onSpawnChildThread: async () => {},
        onOpenRecord: () => {},
      }),
    );
    assert.match(regularContextHtml, /\+ New subthread/);

    // ADR 0098: inline named Environment trigger + inline Worktree pill + Settings Environments manager
    const customEnvThread = makeShellThread({
      id: "th_named_env",
      title: "Release cut",
      environmentKind: "git-worktree",
      executionPolicy: {
        ...makeShellThread().executionPolicy,
        capabilityProfile: "code-execution",
        localApprovalMode: "accept-edits",
      },
      environmentConfig: {
        repositoryId: "repo_oe",
        referenceRepositoryIds: ["repo_cloud"],
        environmentId: "env_release",
        branchName: "oe/release-cut",
      },
    });
    const namedEnvCanvasHtml = renderToStaticMarkup(
      createElement(ThreadCanvas, {
        workspaceName: "Northstar Studio",
        workspaceId: "ws_north",
        thread: customEnvThread,
        workspaceRepositories: [repoOe, repoCloud],
        workspaceEnvironments: [
          {
            id: "builtin:workspace-only",
            workspaceConnectionId: "ws_north",
            memberId: "mem_1",
            source: "builtin",
            name: "Business data only",
            description: "OwnEverything data only — no local files or commands",
            runtimeKind: "scratch",
            primaryRepositoryId: null,
            referenceRepositoryIds: [],
            defaultLocalApprovalMode: "standard",
            maxLocalApprovalMode: "standard",
            workspaceAuthorityOverride: null,
            archivedAt: null,
            createdAt: "2026-12-20T00:00:00.000Z",
            updatedAt: "2026-12-20T00:00:00.000Z",
          },
          {
            id: "env_release",
            workspaceConnectionId: "ws_north",
            memberId: "mem_1",
            source: "custom",
            name: "Release Stack",
            description: "Core + Cloud ref",
            runtimeKind: "git-worktree",
            primaryRepositoryId: "repo_oe",
            referenceRepositoryIds: ["repo_cloud"],
            defaultLocalApprovalMode: "standard",
            maxLocalApprovalMode: "accept-edits",
            workspaceAuthorityOverride: null,
            archivedAt: null,
            createdAt: "2026-12-20T00:00:00.000Z",
            updatedAt: "2026-12-20T00:00:00.000Z",
          },
        ],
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
        ],
        providerHealthById: {},
        grantedFolders: [],
        operationsByKey: {},
        onToggleContextRail: () => {},
        onCreateThread: async () => {},
        onSendTurn: async () => {},
        onEnqueueFollowUp: async () => {},
        onAddGrantedFolder: async () => null,
        onInspectGitRepo: async () => ({
          isGitRepo: true,
          repoRoot: "/Users/dev/code/owneverything",
          currentBranch: "main",
          headSha: "1112223",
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
        onStageAttachment: async () => ({ threadId: customEnvThread.id }),
        onRemoveStagedAttachment: async () => {},
        onOpenExternalUrl: () => {},
        onOpenRecord: () => {},
      }),
    );
    assert.match(namedEnvCanvasHtml, /Release Stack/);
    assert.match(namedEnvCanvasHtml, /\+1 ro/);
    assert.match(namedEnvCanvasHtml, /aria-label="Execution mode"[^>]*>.*Worktree/);
    assert.match(namedEnvCanvasHtml, /oe\/release-cut/);

    const settingsEnvHtml = renderToStaticMarkup(
      createElement(SettingsView, {
        inTauri: true,
        subNavIndex: 1,
        localStatus: null,
        sidecarStatus: null,
        activeWorkspaceId: "ws_north",
        activeWorkspaceName: "Northstar Studio",
        workspaces: [],
        connections: [],
        providers: [],
        providerHealthById: {},
        providerUsageById: {},
        grantedFolders: [],
        workspaceRepositories: [repoOe, repoCloud],
        workspaceEnvironments: [
          {
            id: "env_release",
            workspaceConnectionId: "ws_north",
            memberId: "mem_1",
            source: "custom",
            name: "Release Stack",
            description: "Core + Cloud ref",
            runtimeKind: "git-worktree",
            primaryRepositoryId: "repo_oe",
            referenceRepositoryIds: ["repo_cloud"],
            defaultLocalApprovalMode: "standard",
            maxLocalApprovalMode: "accept-edits",
            workspaceAuthorityOverride: null,
            archivedAt: null,
            createdAt: "2026-12-20T00:00:00.000Z",
            updatedAt: "2026-12-20T00:00:00.000Z",
          },
        ],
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
        onCreateEnvironment: async () => ({}),
        onUpdateEnvironment: async () => ({}),
        onArchiveEnvironment: async () => ({}),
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
    assert.match(settingsEnvHtml, />Environments</);
    assert.match(settingsEnvHtml, /\+ New environment/);
    assert.match(settingsEnvHtml, /Business data only/);
    assert.match(settingsEnvHtml, /Built-in/);
    assert.match(settingsEnvHtml, /Release Stack/);
    assert.match(settingsEnvHtml, /max Accept edits/);
  });

  it("Workstream B: Day 1 0-repo disclosure, learned project defaults, Sidebar project headers, conditional Settings card, AutomationsView cards, and ContextRail polish", () => {
    const repoOe: WorkspaceRepositoryWithCheckout = {
      repository: {
        id: "repo_oe",
        workspaceConnectionId: "ws_north",
        kind: "git",
        name: "owneverything",
        shortTag: "oe",
        normalizedRemoteUrl: "https://github.com/acme/owneverything.git",
        scmHost: "github",
        externalRepoFullName: "acme/owneverything",
        externalRepoId: "1",
        archivedAt: null,
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
      checkouts: [
        {
          id: "chk_oe",
          repositoryId: "repo_oe",
          workspaceConnectionId: "ws_north",
          memberId: "mem_1",
          canonicalPath: "/Users/dev/code/owneverything",
          grantRef: "/Users/dev/code/owneverything",
          isPrimaryCheckout: true,
          validationState: "valid",
          detectedRemoteUrl: null,
          currentBranch: "main",
          headSha: "1112223",
          dirtyFileCount: 0,
          activeWorktreeCount: 0,
          lastInspectedAt: null,
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
      ],
      activeCheckout: {
        id: "chk_oe",
        repositoryId: "repo_oe",
        workspaceConnectionId: "ws_north",
        memberId: "mem_1",
        canonicalPath: "/Users/dev/code/owneverything",
        grantRef: "/Users/dev/code/owneverything",
        isPrimaryCheckout: true,
        validationState: "valid",
        detectedRemoteUrl: null,
        currentBranch: "main",
        headSha: "1112223",
        dirtyFileCount: 0,
        activeWorktreeCount: 0,
        lastInspectedAt: null,
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
    };
    const repoCloud: WorkspaceRepositoryWithCheckout = {
      repository: {
        id: "repo_cloud",
        workspaceConnectionId: "ws_north",
        kind: "git",
        name: "owneverything-cloud",
        shortTag: "cloud",
        normalizedRemoteUrl: "https://github.com/acme/owneverything-cloud.git",
        scmHost: "github",
        externalRepoFullName: "acme/owneverything-cloud",
        externalRepoId: "2",
        archivedAt: null,
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
      checkouts: [
        {
          id: "chk_cloud",
          repositoryId: "repo_cloud",
          workspaceConnectionId: "ws_north",
          memberId: "mem_1",
          canonicalPath: "/Users/dev/code/owneverything-cloud",
          grantRef: "/Users/dev/code/owneverything-cloud",
          isPrimaryCheckout: true,
          validationState: "valid",
          detectedRemoteUrl: null,
          currentBranch: "main",
          headSha: "4445556",
          dirtyFileCount: 0,
          activeWorktreeCount: 0,
          lastInspectedAt: null,
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
      ],
      activeCheckout: {
        id: "chk_cloud",
        repositoryId: "repo_cloud",
        workspaceConnectionId: "ws_north",
        memberId: "mem_1",
        canonicalPath: "/Users/dev/code/owneverything-cloud",
        grantRef: "/Users/dev/code/owneverything-cloud",
        isPrimaryCheckout: true,
        validationState: "valid",
        detectedRemoteUrl: null,
        currentBranch: "main",
        headSha: "4445556",
        dirtyFileCount: 0,
        activeWorktreeCount: 0,
        lastInspectedAt: null,
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
    };
    const builtinEnv = {
      id: "builtin:workspace-only",
      workspaceConnectionId: "ws_north",
      memberId: "mem_1",
      source: "builtin" as const,
      name: "Business data only",
      description: "OwnEverything data only — no local files or commands",
      runtimeKind: "scratch" as const,
      primaryRepositoryId: null,
      referenceRepositoryIds: [],
      defaultLocalApprovalMode: "standard" as const,
      maxLocalApprovalMode: "standard" as const,
      workspaceAuthorityOverride: null,
      archivedAt: null,
      createdAt: "1970-01-01T00:00:00.000Z",
      updatedAt: "1970-01-01T00:00:00.000Z",
    };
    const activeCustomEnv = {
      id: "env_release",
      workspaceConnectionId: "ws_north",
      memberId: "mem_1",
      source: "custom" as const,
      name: "Core + Cloud",
      description: "Primary core with cloud ref",
      runtimeKind: "git-worktree" as const,
      primaryRepositoryId: "repo_oe",
      referenceRepositoryIds: ["repo_cloud"],
      defaultLocalApprovalMode: "accept-edits" as const,
      maxLocalApprovalMode: "accept-edits" as const,
      workspaceAuthorityOverride: null,
      archivedAt: null,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    };
    const archivedCustomEnv = {
      ...activeCustomEnv,
      id: "env_archived",
      name: "Legacy Stack",
      archivedAt: "2026-12-21T00:00:00.000Z",
    };

    const baseDraftProps = (
      overrides: Partial<ThreadCanvasProps> = {},
    ): ThreadCanvasProps => ({
      workspaceName: "Northstar Studio",
      workspaceId: "ws_north",
      composeMode: "draft",
      thread: null,
      threads: [],
      workspaceRepositories: [],
      workspaceEnvironments: [builtinEnv],
      projectDefaultEnvironments: [],
      projectDefaultDismissals: [],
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
      providers: [
        {
          id: "claude",
          displayName: "Claude Code",
          supportedProfiles: ["business", "folder-read", "folder-write", "code-execution"],
          supportedApprovalModes: ["standard", "accept-edits", "full-access"],
          streaming: true,
          durableResume: true,
          cooperativeInterrupt: true,
          steerWhileRunning: false,
          compaction: false,
          supportsMcpHttp: true,
        },
      ],
      providerHealthById: {},
      grantedFolders: [],
      operationsByKey: {},
      onToggleContextRail: () => {},
      onCreateThread: async () => {},
      onSendTurn: async () => {},
      onEnqueueFollowUp: async () => {},
      onAddGrantedFolder: async () => null,
      onInspectGitRepo: async () => ({
        isGitRepo: true,
        repoRoot: "/Users/dev/code/owneverything",
        currentBranch: "main",
        headSha: "1112223",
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
      onStageAttachment: async () => ({ threadId: "__draft__" }),
      onRemoveStagedAttachment: async () => {},
      onOpenExternalUrl: () => {},
      onOpenRecord: () => {},
      ...overrides,
    });

    // 1. Day 1 (0 repos) progressive disclosure in ThreadCanvas
    const day1Html = renderToStaticMarkup(
      createElement(ThreadCanvas, baseDraftProps()),
    );
    assert.match(day1Html, /New thread in Northstar Studio/);
    assert.match(day1Html, /Business data only/);
    const canvasSource = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "ThreadCanvas.tsx"),
      "utf8",
    );
    assert.match(
      canvasSource,
      /customEnvironments\.length === 0 &&[\s\S]*?repoEnvironments\.length === 0[\s\S]*?Add local folder or repo…/,
    );
    assert.match(
      canvasSource,
      /handleDay1AddFolderOrRepo[\s\S]*?if \(added\) \{[\s\S]*?setPopMenu\("env"\)/,
    );

    // 2. Learned-in-1-click Project defaults in ThreadCanvas:
    //    a) Pre-linked project draft with NO default -> Business data only + quiet .sugg-chip from existing project thread
    const priorProjectThread = makeShellThread({
      id: "th_proj_prior",
      title: "Earlier Launch work",
      environmentKind: "git-worktree",
      environmentConfig: {
        repositoryId: "repo_oe",
        referenceRepositoryIds: ["repo_cloud"],
        environmentId: "env_release",
      },
      explicitRecords: [
        {
          threadId: "th_proj_prior",
          workspaceId: "ws_north",
          module: "projects",
          entity: "project",
          recordId: "proj_launch",
          label: "Launch Q4",
          linkRole: "primary",
          createdAt: "2026-12-20T00:00:00.000Z",
        },
      ],
    });
    const projectDraftNoDefaultHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        baseDraftProps({
          threads: [priorProjectThread],
          workspaceRepositories: [repoOe, repoCloud],
          workspaceEnvironments: [builtinEnv, activeCustomEnv],
          draftComposer: {
            workspaceConnectionId: "ws_north",
            draftId: "draft-proj-nodef",
            text: "",
            attachments: [],
            providerId: "claude",
            model: null,
            effort: null,
            environmentKind: "workspace-only",
            folderPath: null,
            useWorktree: false,
            localApprovalMode: "standard",
            environmentSelection: null,
            linkedRecords: [
              {
                module: "projects",
                entity: "project",
                recordId: "proj_launch",
                label: "Launch Q4",
                linkRole: "primary",
              },
            ],
            fromProjectDefault: false,
            updatedAt: "2026-12-22T00:00:00.000Z",
          },
        }),
      ),
    );
    assert.match(projectDraftNoDefaultHtml, /Launch Q4 \//);
    assert.match(projectDraftNoDefaultHtml, /New thread in Launch Q4/);
    assert.match(
      projectDraftNoDefaultHtml,
      /Starts with business data only\. Pick a repo below when you need code\./,
    );
    assert.match(
      projectDraftNoDefaultHtml,
      /class="sugg-chip"[\s\S]*?Core \+ Cloud[\s\S]*?used in this project/,
    );
    assert.doesNotMatch(projectDraftNoDefaultHtml, /class="from-default"/);

    //    b) Pre-linked project draft WITH active project default (fromProjectDefault: true) -> .from-default + Ready copy
    const projectDraftWithDefaultHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        baseDraftProps({
          workspaceRepositories: [repoOe, repoCloud],
          workspaceEnvironments: [builtinEnv, activeCustomEnv],
          projectDefaultEnvironments: [
            {
              workspaceConnectionId: "ws_north",
              memberId: "mem_1",
              projectRecordId: "proj_launch",
              environmentId: "env_release",
              updatedAt: "2026-12-22T00:00:00.000Z",
            },
          ],
          draftComposer: {
            workspaceConnectionId: "ws_north",
            draftId: "draft-proj-def",
            text: "",
            attachments: [],
            providerId: "claude",
            model: null,
            effort: null,
            environmentKind: "git-worktree",
            folderPath: "/Users/dev/code/owneverything",
            useWorktree: true,
            localApprovalMode: "accept-edits",
            environmentSelection: {
              mode: "repos",
              environmentId: "env_release",
              primaryRepositoryId: "repo_oe",
              worktree: true,
              referenceRepositoryIds: ["repo_cloud"],
            },
            linkedRecords: [
              {
                module: "projects",
                entity: "project",
                recordId: "proj_launch",
                label: "Launch Q4",
                linkRole: "primary",
              },
            ],
            fromProjectDefault: true,
            updatedAt: "2026-12-22T00:00:00.000Z",
          },
        }),
      ),
    );
    assert.match(projectDraftWithDefaultHtml, /Ready in <b>Core \+ Cloud<\/b>\. Send when you’re ready, with no extra setup step\./);
    assert.match(projectDraftWithDefaultHtml, /class="from-default"[\s\S]*?Project default/);

    //    c) Verify .env-offer (Remember / Update / Undo / Dismiss), fromProjectDefault restart-resilient confirmation skip (while Full access still prompts), and no global defaults overwrite
    assert.match(canvasSource, /Always use <b>\{offerEnv\.name\}<\/b> for/);
    assert.match(canvasSource, /Use <b>\{offerEnv\.name\}<\/b> instead of \{priorDefaultEnv\.name\}[\s\S]*?for/);
    assert.match(canvasSource, /priorDefaultEnv \? "Update" : "Remember"/);
    assert.match(
      canvasSource,
      /className="env-offer saved"[\s\S]*?>[\s\S]*?Undo[\s\S]*?<\/button>/,
    );
    assert.match(canvasSource, /draftComposer\?\.fromProjectDefault === true/);
    assert.match(canvasSource, /if \(activeProject === null\) \{[\s\S]*?onUpdateRememberedDefaults/);

    // 3. Sidebar (groupMode === "project"): .phead, .pdef, +, ..., flyout restricted ONLY to entity === "project", task-only under "Linked tasks", activeDraftProject row
    const taskOnlyThread = makeShellThread({
      id: "th_task_only",
      title: "Standalone task",
      explicitRecords: [
        {
          threadId: "th_task_only",
          workspaceId: "ws_north",
          module: "projects",
          entity: "task",
          recordId: "task_99",
          label: "Ship CLI patch",
          linkRole: "primary",
          createdAt: "2026-12-20T00:00:00.000Z",
        },
      ],
    });
    const noProjectThread = makeShellThread({
      id: "th_no_proj",
      title: "General question",
    });
    assert.deepEqual(
      getExplicitProjectGroupForThread(undefined, taskOnlyThread),
      { key: "projects:__linked_tasks__", label: "Linked tasks" },
    );
    assert.deepEqual(
      getExplicitProjectGroupForThread(undefined, priorProjectThread),
      { key: "projects:project:proj_launch", label: "Launch Q4" },
    );

    const sectionsCheck = buildSidebarSections({
      filterMode: "all",
      groupMode: "project",
      threads: [priorProjectThread, taskOnlyThread, noProjectThread],
      workspaceRepositories: [repoOe, repoCloud],
      recordsByThread: {},
      activeDraftProject: { recordId: "proj_investor", label: "Investor Update" },
    });
    assert.deepEqual(
      sectionsCheck.sections.map((s) => ({ key: s.key, heading: s.heading })),
      [
        { key: "project:projects:project:proj_launch", heading: "Launch Q4" },
        { key: "project:projects:__linked_tasks__", heading: "Linked tasks" },
        { key: "project:projects:project:proj_investor", heading: "Investor Update" },
        { key: "project:none", heading: "No project" },
      ],
    );

    const sidebarProjHtml = renderToStaticMarkup(
      createElement(Sidebar, {
        activeInlineView: "threads",
        workspaces: SAMPLE_WORKSPACES,
        activeWorkspaceId: "ws_north",
        localStatus: STOPPED_LOCAL,
        threads: [priorProjectThread, taskOnlyThread, noProjectThread],
        activeThreadId: null,
        groupMode: "project",
        workspaceRepositories: [repoOe, repoCloud],
        workspaceEnvironments: [builtinEnv, activeCustomEnv],
        projectDefaultEnvironments: [
          {
            workspaceConnectionId: "ws_north",
            memberId: "mem_1",
            projectRecordId: "proj_launch",
            environmentId: "env_release",
            updatedAt: "2026-12-22T00:00:00.000Z",
          },
        ],
        activeDraftProject: { recordId: "proj_investor", label: "Investor Update" },
        onCreateThread: () => {},
        onSelectThread: () => {},
        onArchiveThread: () => {},
      }),
    );
    assert.match(sidebarProjHtml, /class="phead"[\s\S]*?Launch Q4[\s\S]*?class="pdef"[\s\S]*?Core \+ Cloud/);
    assert.match(sidebarProjHtml, /aria-label="New thread in Launch Q4"/);
    assert.match(sidebarProjHtml, /aria-label="Launch Q4 options"/);
    assert.match(sidebarProjHtml, /aria-label="New thread in Investor Update"/);
    assert.match(sidebarProjHtml, /class="srow sub on"[\s\S]*?>New thread</);
    assert.match(sidebarProjHtml, /class="shead"[^>]*><span[^>]*>Linked tasks<\/span>/);
    assert.doesNotMatch(sidebarProjHtml, /aria-label="New thread in Linked tasks"/);
    assert.doesNotMatch(sidebarProjHtml, /aria-label="No project options"/);
    const sidebarSource = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "Sidebar.tsx"),
      "utf8",
    );
    assert.match(sidebarSource, /className="pop flyout"[\s\S]*?Business data only[\s\S]*?Clear default/);

    // 4. SettingsView: conditional Project defaults card hidden when 0 defaults, rendered when >= 1
    const settingsNoDefaultsHtml = renderToStaticMarkup(
      createElement(SettingsView, {
        inTauri: true,
        subNavIndex: 1,
        localStatus: STOPPED_LOCAL,
        sidecarStatus: null,
        activeWorkspaceId: "ws_north",
        activeWorkspaceName: "Northstar Studio",
        workspaces: [],
        connections: [],
        providers: [],
        providerHealthById: {},
        providerUsageById: {},
        grantedFolders: [],
        workspaceRepositories: [repoOe, repoCloud],
        workspaceEnvironments: [builtinEnv, activeCustomEnv],
        projectDefaultEnvironments: [],
        threads: [priorProjectThread],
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
        onRefreshUsage: async () => {},
        onRefreshDeviceGrants: async () => {},
        onGrantDeviceExecution: async () => {},
        onRevokeDeviceExecution: async () => {},
        onSaveNotificationPrefs: async () => {},
        onSaveByokCredential: async () => {},
        onDeleteByokCredential: async () => {},
      }),
    );
    assert.doesNotMatch(settingsNoDefaultsHtml, />Project defaults</);

    const settingsWithDefaultsHtml = renderToStaticMarkup(
      createElement(SettingsView, {
        inTauri: true,
        subNavIndex: 1,
        localStatus: STOPPED_LOCAL,
        sidecarStatus: null,
        activeWorkspaceId: "ws_north",
        activeWorkspaceName: "Northstar Studio",
        workspaces: [],
        connections: [],
        providers: [],
        providerHealthById: {},
        providerUsageById: {},
        grantedFolders: [],
        workspaceRepositories: [repoOe, repoCloud],
        workspaceEnvironments: [builtinEnv, activeCustomEnv],
        projectDefaultEnvironments: [
          {
            workspaceConnectionId: "ws_north",
            memberId: "mem_1",
            projectRecordId: "proj_launch",
            environmentId: "env_release",
            updatedAt: "2026-12-22T00:00:00.000Z",
          },
        ],
        threads: [priorProjectThread],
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
        onSetProjectDefault: async () => {},
        onSaveProviderOverrides: async (o) => o,
        onProbeProviders: async () => {},
        onRefreshUsage: async () => {},
        onRefreshDeviceGrants: async () => {},
        onGrantDeviceExecution: async () => {},
        onRevokeDeviceExecution: async () => {},
        onSaveNotificationPrefs: async () => {},
        onSaveByokCredential: async () => {},
        onDeleteByokCredential: async () => {},
      }),
    );
    assert.match(settingsWithDefaultsHtml, />Project defaults</);
    assert.match(settingsWithDefaultsHtml, /Launch Q4/);
    assert.match(settingsWithDefaultsHtml, /New threads start in Core \+ Cloud/);
    assert.match(settingsWithDefaultsHtml, />Change\s*<svg/);
    assert.match(settingsWithDefaultsHtml, />Clear</);

    // 5. AutomationsView: business-only card, local/code .auth card, fail-closed archived banner, and Recent runs Environment column
    const baseSched = {
      enabled: true,
      pausedAt: null,
      pausedReason: null,
      scheduleKind: "cron" as const,
      cronExpression: "0 9 * * *",
      timeZone: "UTC",
      runAt: null,
      ownerUserId: "user_1",
      agentId: null,
      threadMode: "fresh" as const,
      threadKey: null,
      nextRunAt: "Tomorrow 09:00",
      lastRunAt: null,
      lastOutcome: null,
      responsibleMemberId: "user_1",
      version: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    };
    const businessSched = {
      ...baseSched,
      id: "sched_biz",
      name: "Weekly Deal Digest",
      mode: "agent" as const,
      executionTarget: "cloud" as const,
      prompt: "Summarize open deals",
      scriptConfig: null,
    };
    const localAuthSched = {
      ...baseSched,
      id: "sched_local_ok",
      name: "Nightly PR Review",
      mode: "agent" as const,
      executionTarget: "paired_desktop" as const,
      prompt: "Review PRs",
      scriptConfig: {
        commandId: "claude" as const,
        workingDir: "/Users/dev/code/owneverything",
        timeoutMs: 60_000,
      },
    };
    const archivedFailClosedSched = {
      ...baseSched,
      id: "sched_fail_closed",
      name: "Release Smoke Script",
      mode: "script" as const,
      executionTarget: "paired_desktop" as const,
      prompt: "",
      scriptConfig: {
        scriptPath: "/Users/dev/code/owneverything/smoke.mjs",
        workingDir: "/Users/dev/code/owneverything",
        timeoutMs: 60_000,
      },
    };

    const automationsHtml = renderToStaticMarkup(
      createElement(AutomationsView, {
        workspaceName: "Northstar Studio",
        subNavIndex: 0,
        automations: [
          {
            workspaceId: "ws_north",
            workspaceName: "Northstar Studio",
            schedule: businessSched,
            threadId: null,
          },
          {
            workspaceId: "ws_north",
            workspaceName: "Northstar Studio",
            schedule: localAuthSched,
            threadId: "th_nightly",
          },
          {
            workspaceId: "ws_north",
            workspaceName: "Northstar Studio",
            schedule: archivedFailClosedSched,
            threadId: null,
          },
        ],
        runs: [],
        operationsByKey: {},
        workspaceEnvironments: [builtinEnv, activeCustomEnv, archivedCustomEnv],
        workspaceRepositories: [repoOe, repoCloud],
        deviceGrants: [
          {
            id: "dg_ok",
            workspaceId: "ws_north",
            memberId: "mem_1",
            scheduleId: "sched_local_ok",
            commandIdentity: "claude",
            workingDir: "/Users/dev/code/owneverything",
            configVersion: "1",
            environmentId: "env_release",
            status: "active",
            grantedAt: "2026-12-20T00:00:00.000Z",
            invalidatedAt: null,
          },
          {
            id: "dg_arch",
            workspaceId: "ws_north",
            memberId: "mem_1",
            scheduleId: "sched_fail_closed",
            commandIdentity: "node",
            workingDir: "/Users/dev/code/owneverything",
            configVersion: "1",
            environmentId: "env_archived",
            status: "active",
            grantedAt: "2026-12-20T00:00:00.000Z",
            invalidatedAt: null,
          },
        ],
        onRefresh: () => {},
        onTrigger: async () => {},
        onPause: async () => {},
        onResume: async () => {},
        onOpenThread: () => {},
      }),
    );
    assert.match(automationsHtml, /Business data only · zero setup/);
    assert.match(
      automationsHtml,
      /chosen automatically, no local filesystem access/,
    );
    assert.match(automationsHtml, /Authorized on this Mac/);
    assert.match(automationsHtml, /<dt>Writes<\/dt>[\s\S]*?owneverything[\s\S]*?worktree/);
    assert.match(automationsHtml, /<dt>Reads<\/dt>[\s\S]*?owneverything-cloud[\s\S]*?read-only/);
    assert.match(automationsHtml, /<dt>Approval ceiling<\/dt>[\s\S]*?Accept edits/);
    assert.match(automationsHtml, /Paused · fail closed/);
    assert.match(
      automationsHtml,
      /role="alert"[\s\S]*?Environment archived — choose an active environment to resume\./,
    );
    assert.match(
      automationsHtml,
      /disabled=""[^>]*>[\s\S]*?Re-authorize &amp; resume/,
    );

    const automationsSource = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "AutomationsView.tsx"),
      "utf8",
    );
    assert.match(
      automationsSource,
      /disabled=\{auth\.requiresLocalFiles\}[\s\S]*?This automation needs local files/,
    );

    const recentRunsHtml = renderToStaticMarkup(
      createElement(AutomationsView, {
        workspaceName: "Northstar Studio",
        subNavIndex: 1,
        automations: [
          {
            workspaceId: "ws_north",
            workspaceName: "Northstar Studio",
            schedule: businessSched,
            threadId: null,
          },
          {
            workspaceId: "ws_north",
            workspaceName: "Northstar Studio",
            schedule: archivedFailClosedSched,
            threadId: null,
          },
        ],
        runs: [
          {
            workspaceId: "ws_north",
            workspaceName: "Northstar Studio",
            kind: "scheduled",
            id: "run_biz_1",
            title: "Weekly Deal Digest",
            status: "succeeded",
            target: "cloud",
            updatedAt: "2026-12-22T00:00:00.000Z",
            summary: "Done",
            error: null,
            scheduleId: "sched_biz",
            threadId: null,
          },
          {
            workspaceId: "ws_north",
            workspaceName: "Northstar Studio",
            kind: "scheduled",
            id: "run_fail_1",
            title: "Release Smoke Script",
            status: "failed",
            target: "paired_desktop",
            updatedAt: "2026-12-22T01:00:00.000Z",
            summary: null,
            error: "ENVIRONMENT_ARCHIVED: Bound environment 'Legacy Stack' is archived",
            scheduleId: "sched_fail_closed",
            threadId: "th_fail",
          },
          {
            workspaceId: "ws_north",
            workspaceName: "Northstar Studio",
            kind: "scheduled",
            id: "run_named_1",
            title: "Nightly PR Review",
            status: "succeeded",
            target: "paired_desktop",
            updatedAt: "2026-12-22T02:00:00.000Z",
            summary: "All clean",
            error: null,
            scheduleId: "sched_local_ok",
            environmentId: "env_release",
            environmentName: "Release Stack",
            threadId: "th_ok",
          },
          {
            workspaceId: "ws_north",
            workspaceName: "Northstar Studio",
            kind: "scheduled",
            id: "run_arch_id",
            title: "Archived Env Run",
            status: "failed",
            target: "paired_desktop",
            updatedAt: "2026-12-22T03:00:00.000Z",
            summary: null,
            error: "ENVIRONMENT_ARCHIVED",
            scheduleId: "sched_fail_closed",
            environmentId: "env_archived",
            threadId: null,
          },
          {
            workspaceId: "ws_north",
            workspaceName: "Northstar Studio",
            kind: "scheduled",
            id: "run_removed_id",
            title: "Removed Env Run",
            status: "failed",
            target: "paired_desktop",
            updatedAt: "2026-12-22T04:00:00.000Z",
            summary: null,
            error: "ENVIRONMENT_ARCHIVED",
            scheduleId: "sched_fail_closed",
            environmentId: "env_deleted_99",
            threadId: null,
          },
        ],
        operationsByKey: {},
        workspaceEnvironments: [builtinEnv, activeCustomEnv, archivedCustomEnv],
        workspaceRepositories: [repoOe, repoCloud],
        deviceGrants: [
          {
            id: "dg_arch",
            workspaceId: "ws_north",
            memberId: "mem_1",
            scheduleId: "sched_fail_closed",
            commandIdentity: "node",
            workingDir: "/Users/dev/code/owneverything",
            configVersion: "1",
            environmentId: "env_archived",
            status: "active",
            grantedAt: "2026-12-20T00:00:00.000Z",
            invalidatedAt: null,
          },
        ],
        onRefresh: () => {},
        onTrigger: async () => {},
        onPause: async () => {},
        onResume: async () => {},
        onOpenThread: () => {},
      }),
    );
    assert.match(recentRunsHtml, /<th>Environment<\/th>/);
    assert.match(recentRunsHtml, /<td>Business data only<\/td>/);
    // Run lacking environmentId/environmentName MUST render "—" (never backfilling from current deviceGrants)
    assert.match(recentRunsHtml, /Release Smoke Script[\s\S]*?<td[^>]*><span[^>]*>—<\/span><\/td>/);
    assert.match(recentRunsHtml, /<td>Release Stack<\/td>/);
    assert.match(recentRunsHtml, /Legacy Stack\s*<span class="arch">archived<\/span>/);
    assert.match(recentRunsHtml, /Removed environment\s*<span class="arch">archived<\/span>/);
    assert.match(recentRunsHtml, /Skipped · fail closed/);

    // 6. ContextRail: per-thread newSubFormByThread isolation & Escape blocked when modal/search/popover open
    const contextRailSource = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "ContextRail.tsx"),
      "utf8",
    );
    assert.match(
      contextRailSource,
      /const \[newSubFormByThread, setNewSubFormByThread\] = useState[\s\S]*?newSubFormByThread\[curThreadId\]/,
    );
    assert.match(
      contextRailSource,
      /document\.querySelector\("\.modal-backdrop, \.search-backdrop, \.pop"\)[\s\S]*?return;/,
    );
  });

  it("Astra/Fable/Challenger frontend regressions: ThreadCanvas offer/consent/workspace-scoping, Sidebar repo+custom menu, SettingsView fallbacks + recordsByThread, and AutomationsView member/checkout/agent cards", () => {
    const repoOe: WorkspaceRepositoryWithCheckout = {
      repository: {
        id: "repo_oe",
        workspaceConnectionId: "ws_north",
        kind: "git",
        name: "owneverything",
        shortTag: "oe",
        normalizedRemoteUrl: null,
        scmHost: null,
        externalRepoFullName: null,
        externalRepoId: null,
        archivedAt: null,
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
      checkouts: [],
      activeCheckout: {
        id: "chk_oe",
        repositoryId: "repo_oe",
        workspaceConnectionId: "ws_north",
        memberId: "mem_1",
        canonicalPath: "/repos/oe",
        grantRef: "/repos",
        isPrimaryCheckout: true,
        validationState: "valid",
        detectedRemoteUrl: null,
        currentBranch: "main",
        headSha: "111",
        dirtyFileCount: 0,
        activeWorktreeCount: 0,
        lastInspectedAt: null,
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
    };
    const repoMissing: WorkspaceRepositoryWithCheckout = {
      ...repoOe,
      repository: {
        ...repoOe.repository,
        id: "repo_missing",
        name: "missing-repo",
        shortTag: "miss",
      },
      activeCheckout: {
        ...repoOe.activeCheckout!,
        id: "chk_missing",
        repositoryId: "repo_missing",
        canonicalPath: "/repos/missing",
        validationState: "missing",
      },
    };
    const customEnv = {
      id: "env_custom_1",
      workspaceConnectionId: "ws_north",
      memberId: "mem_1",
      source: "custom" as const,
      name: "Core Stack",
      description: null,
      runtimeKind: "git-worktree" as const,
      primaryRepositoryId: "repo_oe",
      referenceRepositoryIds: [],
      defaultLocalApprovalMode: "accept-edits" as const,
      maxLocalApprovalMode: "accept-edits" as const,
      workspaceAuthorityOverride: null,
      archivedAt: null,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    };

    // 1. ThreadCanvas: source invariants + mismatched project default does NOT render .from-default
    const canvasSource = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "ThreadCanvas.tsx"),
      "utf8",
    );
    assert.match(
      canvasSource,
      /maybeOfferProjectDefault[\s\S]*?currentProjectDefault\?\.environmentId === nextEnv\.id[\s\S]*?setOfferEnv\(null\)/,
    );
    assert.match(
      canvasSource,
      /isProjectDefaultConsented[\s\S]*?currentProjectDefault\.environmentId === effectiveEnvId/,
    );
    assert.match(
      canvasSource,
      /setPendingDraftSubmit\([\s\S]*?linkedRecords:/,
    );
    assert.match(
      canvasSource,
      /const dismissalKey = `\$\{workspaceId\}::\$\{activeProject\.recordId\}`;/,
    );
    assert.match(
      canvasSource,
      /handleUndoProjectDefault[\s\S]*?fromProjectDefault:\s*Boolean\(/,
    );
    // + Add local folder or repo… remains rendered even in the 1+ repo branch
    const envMenuFooterMatch = canvasSource.match(
      /customEnvironments\.length === 0 &&[\s\S]*?Manage repos &amp; environments…/,
    );
    assert.ok(envMenuFooterMatch);
    assert.equal(
      (envMenuFooterMatch[0].match(/Add local folder or repo…/g) ?? []).length,
      2,
    );

    const mismatchedDraftHtml = renderToStaticMarkup(
      createElement(ThreadCanvas, {
        workspaceName: "Northstar",
        workspaceId: "ws_north",
        composeMode: "draft",
        thread: null,
        threads: [],
        workspaceRepositories: [repoOe],
        workspaceEnvironments: [customEnv],
        projectDefaultEnvironments: [
          {
            workspaceConnectionId: "ws_north",
            memberId: "mem_1",
            projectRecordId: "proj_x",
            environmentId: "repo:repo_oe",
            updatedAt: "2026-12-22T00:00:00.000Z",
          },
        ],
        draftComposer: {
          workspaceConnectionId: "ws_north",
          draftId: "draft_mismatch",
          text: "",
          attachments: [],
          providerId: "claude",
          model: null,
          effort: null,
          environmentKind: "git-worktree",
          folderPath: "/repos/oe",
          useWorktree: true,
          localApprovalMode: "accept-edits",
          environmentSelection: {
            mode: "repos",
            environmentId: "env_custom_1",
            primaryRepositoryId: "repo_oe",
            worktree: true,
            referenceRepositoryIds: [],
          },
          linkedRecords: [
            {
              module: "projects",
              entity: "project",
              recordId: "proj_x",
              label: "Project X",
              linkRole: "primary",
            },
          ],
          fromProjectDefault: true,
          updatedAt: "2026-12-22T00:00:00.000Z",
        },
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
        providers: [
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
        providerHealthById: {},
        grantedFolders: [],
        operationsByKey: {},
        onToggleContextRail: () => {},
        onCreateThread: async () => {},
        onSendTurn: async () => {},
        onEnqueueFollowUp: async () => {},
        onAddGrantedFolder: async () => null,
        onInspectGitRepo: async () => ({
          isGitRepo: true,
          repoRoot: "/repos/oe",
          currentBranch: "main",
          headSha: "111",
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
        onStageAttachment: async () => ({ threadId: "__draft__" }),
        onRemoveStagedAttachment: async () => {},
        onOpenExternalUrl: () => {},
        onOpenRecord: () => {},
      }),
    );
    assert.doesNotMatch(mismatchedDraftHtml, /class="from-default"/);

    // 2. Sidebar: Default environment flyout includes repo:<id> even when custom environments exist
    const sidebarSource = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "Sidebar.tsx"),
      "utf8",
    );
    assert.match(
      sidebarSource,
      /const missingRepos = activeWorkspaceRepos[\s\S]*?!byId\.has\(`repo:\$\{entry\.repository\.id\}`\)/,
    );

    // 3. SettingsView: "Unknown project" / "Removed environment" fallbacks & recordsByThread merge
    const threadNoExplicit = makeShellThread({
      id: "th_rec_map",
      title: "Linked via recordsByThread",
    });
    const settingsFallbackHtml = renderToStaticMarkup(
      createElement(SettingsView, {
        inTauri: true,
        subNavIndex: 1,
        localStatus: STOPPED_LOCAL,
        sidecarStatus: null,
        activeWorkspaceId: "ws_north",
        activeWorkspaceName: "Northstar",
        workspaces: [],
        connections: [],
        providers: [],
        providerHealthById: {},
        providerUsageById: {},
        grantedFolders: [],
        workspaceRepositories: [repoOe],
        workspaceEnvironments: [customEnv],
        projectDefaultEnvironments: [
          {
            workspaceConnectionId: "ws_north",
            memberId: "mem_1",
            projectRecordId: "proj_from_map",
            environmentId: "env_custom_1",
            updatedAt: "2026-12-22T00:00:00.000Z",
          },
          {
            workspaceConnectionId: "ws_north",
            memberId: "mem_1",
            projectRecordId: "proj_unseen_id",
            environmentId: "env_removed_id",
            updatedAt: "2026-12-22T00:00:00.000Z",
          },
        ],
        threads: [threadNoExplicit],
        recordsByThread: {
          th_rec_map: [
            {
              threadId: "th_rec_map",
              workspaceId: "ws_north",
              module: "projects",
              entity: "project",
              recordId: "proj_from_map",
              label: "Project From Map",
              linkRole: "primary",
              createdAt: "2026-12-22T00:00:00.000Z",
            },
          ],
        },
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
        onRefreshUsage: async () => {},
        onRefreshDeviceGrants: async () => {},
        onGrantDeviceExecution: async () => {},
        onRevokeDeviceExecution: async () => {},
        onSaveNotificationPrefs: async () => {},
        onSaveByokCredential: async () => {},
        onDeleteByokCredential: async () => {},
      }),
    );
    assert.match(settingsFallbackHtml, /Project From Map/);
    assert.match(settingsFallbackHtml, /Unknown project/);
    assert.match(settingsFallbackHtml, /New threads start in Removed environment/);

    // 4. AutomationsView:
    //    - paired_desktop mode === "agent" without workingDir uses .auth card (not cloud business-only badge)
    //    - missing checkout shows "Environment unavailable — checkout missing" & Unavailable badge
    //    - activeMemberId filters out other member's grant
    //    - removed boundEnvId renders "Removed environment"
    const baseSched = {
      enabled: true,
      pausedAt: null,
      pausedReason: null,
      scheduleKind: "cron" as const,
      cronExpression: "0 9 * * *",
      timeZone: "UTC",
      runAt: null,
      ownerUserId: "user_1",
      agentId: null,
      threadMode: "fresh" as const,
      threadKey: null,
      nextRunAt: "Tomorrow 09:00",
      lastRunAt: null,
      lastOutcome: null,
      responsibleMemberId: "user_1",
      version: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    };
    const pairedAgentNoWd = {
      ...baseSched,
      id: "sched_paired_agent",
      name: "Paired Agent Job",
      mode: "agent" as const,
      executionTarget: "paired_desktop" as const,
      prompt: "Check inbox",
      scriptConfig: null,
    };
    const missingCheckoutSched = {
      ...baseSched,
      id: "sched_missing_chk",
      name: "Missing Checkout Job",
      mode: "script" as const,
      executionTarget: "paired_desktop" as const,
      prompt: "",
      scriptConfig: {
        scriptPath: "/repos/missing/run.mjs",
        workingDir: "/repos/missing",
        timeoutMs: 60_000,
      },
    };
    const removedEnvSched = {
      ...baseSched,
      id: "sched_removed_env",
      name: "Removed Env Job",
      mode: "script" as const,
      executionTarget: "paired_desktop" as const,
      prompt: "",
      scriptConfig: {
        scriptPath: "/repos/oe/run.mjs",
        workingDir: "/repos/oe",
        timeoutMs: 60_000,
      },
    };

    const autoRegHtml = renderToStaticMarkup(
      createElement(AutomationsView, {
        workspaceName: "Northstar",
        activeMemberId: "mem_1",
        subNavIndex: 0,
        automations: [
          {
            workspaceId: "ws_north",
            workspaceName: "Northstar",
            schedule: pairedAgentNoWd,
            threadId: null,
          },
          {
            workspaceId: "ws_north",
            workspaceName: "Northstar",
            schedule: missingCheckoutSched,
            threadId: null,
          },
          {
            workspaceId: "ws_north",
            workspaceName: "Northstar",
            schedule: removedEnvSched,
            threadId: null,
          },
        ],
        runs: [],
        operationsByKey: {},
        workspaceEnvironments: [customEnv],
        workspaceRepositories: [repoOe, repoMissing],
        deviceGrants: [
          // Belongs to another member -> must NOT authorize sched_paired_agent for mem_1
          {
            id: "dg_other_member",
            workspaceId: "ws_north",
            memberId: "mem_other",
            scheduleId: "sched_paired_agent",
            commandIdentity: "claude",
            workingDir: "",
            configVersion: "1",
            environmentId: "builtin:workspace-only",
            status: "active",
            grantedAt: "2026-12-22T00:00:00.000Z",
            invalidatedAt: null,
          },
          {
            id: "dg_missing_chk",
            workspaceId: "ws_north",
            memberId: "mem_1",
            scheduleId: "sched_missing_chk",
            commandIdentity: "node",
            workingDir: "/repos/missing",
            configVersion: "1",
            environmentId: "repo:repo_missing",
            status: "active",
            grantedAt: "2026-12-22T00:00:00.000Z",
            invalidatedAt: null,
          },
          {
            id: "dg_removed_env",
            workspaceId: "ws_north",
            memberId: "mem_1",
            scheduleId: "sched_removed_env",
            commandIdentity: "node",
            workingDir: "/repos/oe",
            configVersion: "1",
            environmentId: "env_deleted_xyz",
            status: "active",
            grantedAt: "2026-12-22T00:00:00.000Z",
            invalidatedAt: null,
          },
        ],
        onRefresh: () => {},
        onTrigger: async () => {},
        onPause: async () => {},
        onResume: async () => {},
        onOpenThread: () => {},
      }),
    );
    assert.doesNotMatch(autoRegHtml, /Business data only · zero setup/);
    assert.match(autoRegHtml, /Paired Agent Job[\s\S]*?Needs one-time authorization/);
    assert.match(autoRegHtml, /<span class="arch">Unavailable<\/span>/);
    assert.match(autoRegHtml, /Environment unavailable — checkout missing/);
    assert.match(autoRegHtml, /Removed environment/);

    // 5. Astra re-review frontend regressions:
    //    - AutomationsView grantMatchesSpec workingDir parity & node identity for .js
    //    - AutomationsView evaluateScheduleAuth rejects mixed environmentIds across grants
    //    - AutomationsView Recent runs classifies local historical run even when matchedSchedule is cloud
    //    - ThreadCanvas switching env clears fromProjectDefault & consent
    const customEnv2 = {
      ...customEnv,
      id: "env_custom_2",
      name: "Secondary Stack",
    };
    const subdirSched = {
      ...baseSched,
      id: "sched_subdir_parity",
      name: "Subdir Parity Job",
      mode: "script" as const,
      executionTarget: "paired_desktop" as const,
      prompt: "",
      scriptConfig: {
        workingDir: "/repos/oe",
        timeoutMs: 60_000,
        steps: [
          {
            title: "Pkg Step",
            kind: "script" as const,
            spec: {
              scriptPath: "/repos/oe/packages/cli/run.js",
              workingDir: "/repos/oe/packages/cli",
            },
          },
        ],
      },
    };
    const jsNodeSched = {
      ...baseSched,
      id: "sched_js_node",
      name: "Node JS Job",
      mode: "script" as const,
      executionTarget: "paired_desktop" as const,
      prompt: "",
      scriptConfig: {
        scriptPath: "/repos/oe/run.js",
        workingDir: "/repos/oe",
        timeoutMs: 60_000,
      },
    };
    const mixedEnvSched = {
      ...baseSched,
      id: "sched_mixed_envs",
      name: "Mixed Env Pipe",
      mode: "script" as const,
      executionTarget: "paired_desktop" as const,
      prompt: "",
      scriptConfig: {
        workingDir: "/repos/oe",
        timeoutMs: 60_000,
        steps: [
          {
            title: "Step 1",
            kind: "script" as const,
            spec: { scriptPath: "/repos/oe/s1.mjs", workingDir: "/repos/oe" },
          },
          {
            title: "Step 2",
            kind: "script" as const,
            spec: { scriptPath: "/repos/oe/s2.mjs", workingDir: "/repos/oe" },
          },
        ],
      },
    };
    const nowCloudSched = {
      ...baseSched,
      id: "sched_now_cloud",
      name: "Migrated To Cloud",
      mode: "agent" as const,
      executionTarget: "cloud" as const,
      prompt: "Run cloud",
      scriptConfig: null,
    };

    const autoR2Html = renderToStaticMarkup(
      createElement(AutomationsView, {
        workspaceName: "Northstar",
        activeMemberId: "mem_1",
        subNavIndex: 0,
        automations: [
          { workspaceId: "ws_north", workspaceName: "Northstar", schedule: subdirSched, threadId: null },
          { workspaceId: "ws_north", workspaceName: "Northstar", schedule: jsNodeSched, threadId: null },
          { workspaceId: "ws_north", workspaceName: "Northstar", schedule: mixedEnvSched, threadId: null },
        ],
        runs: [],
        operationsByKey: {},
        workspaceEnvironments: [customEnv, customEnv2],
        workspaceRepositories: [repoOe],
        deviceGrants: [
          // Grant workingDir is repo root "/repos/oe", NOT subdir "/repos/oe/packages/cli" -> must NOT cover subdirSched
          {
            id: "dg_subdir_root_only",
            workspaceId: "ws_north",
            memberId: "mem_1",
            scheduleId: "sched_subdir_parity",
            commandIdentity: "/usr/local/bin/node",
            workingDir: "/repos/oe",
            configVersion: "1",
            environmentId: "env_custom_1",
            status: "active",
            grantedAt: "2026-12-22T00:00:00.000Z",
            invalidatedAt: null,
          },
          // Node identity matches .js script
          {
            id: "dg_js_node",
            workspaceId: "ws_north",
            memberId: "mem_1",
            scheduleId: "sched_js_node",
            commandIdentity: "/usr/local/bin/node",
            workingDir: "/repos/oe",
            configVersion: "1",
            environmentId: "env_custom_1",
            status: "active",
            grantedAt: "2026-12-22T00:00:00.000Z",
            invalidatedAt: null,
          },
          // Two active grants across DIFFERENT environmentIds -> must NOT be Authorized
          {
            id: "dg_mix_1",
            workspaceId: "ws_north",
            memberId: "mem_1",
            scheduleId: "sched_mixed_envs",
            commandIdentity: "/repos/oe/s1.mjs",
            workingDir: "/repos/oe",
            configVersion: "1",
            environmentId: "env_custom_1",
            status: "active",
            grantedAt: "2026-12-22T00:00:00.000Z",
            invalidatedAt: null,
          },
          {
            id: "dg_mix_2",
            workspaceId: "ws_north",
            memberId: "mem_1",
            scheduleId: "sched_mixed_envs",
            commandIdentity: "/repos/oe/s2.mjs",
            workingDir: "/repos/oe",
            configVersion: "1",
            environmentId: "env_custom_2",
            status: "active",
            grantedAt: "2026-12-22T00:00:00.000Z",
            invalidatedAt: null,
          },
        ],
        onRefresh: () => {},
        onTrigger: async () => {},
        onPause: async () => {},
        onResume: async () => {},
        onOpenThread: () => {},
      }),
    );
    assert.match(autoR2Html, /Subdir Parity Job[\s\S]*?Needs one-time authorization/);
    assert.match(autoR2Html, /Node JS Job[\s\S]*?Authorized on this Mac/);
    assert.match(autoR2Html, /Mixed Env Pipe[\s\S]*?Needs one-time authorization/);
    assert.doesNotMatch(autoR2Html, /Mixed Env Pipe[\s\S]*?Authorized on this Mac/);

    // Non-node commandIdentity must NOT match a .js script
    const autoJsMismatchHtml = renderToStaticMarkup(
      createElement(AutomationsView, {
        workspaceName: "Northstar",
        activeMemberId: "mem_1",
        subNavIndex: 0,
        automations: [
          { workspaceId: "ws_north", workspaceName: "Northstar", schedule: jsNodeSched, threadId: null },
        ],
        runs: [],
        operationsByKey: {},
        workspaceEnvironments: [customEnv],
        workspaceRepositories: [repoOe],
        deviceGrants: [
          {
            id: "dg_js_wrong_bin",
            workspaceId: "ws_north",
            memberId: "mem_1",
            scheduleId: "sched_js_node",
            commandIdentity: "python3",
            workingDir: "/repos/oe",
            configVersion: "1",
            environmentId: "env_custom_1",
            status: "active",
            grantedAt: "2026-12-22T00:00:00.000Z",
            invalidatedAt: null,
          },
        ],
        onRefresh: () => {},
        onTrigger: async () => {},
        onPause: async () => {},
        onResume: async () => {},
        onOpenThread: () => {},
      }),
    );
    assert.match(autoJsMismatchHtml, /Node JS Job[\s\S]*?Needs one-time authorization/);

    // Recent runs: historical local run keeps its local environment even when schedule moved to cloud
    const recentRunsHistoricalHtml = renderToStaticMarkup(
      createElement(AutomationsView, {
        workspaceName: "Northstar",
        activeMemberId: "mem_1",
        subNavIndex: 1,
        automations: [
          { workspaceId: "ws_north", workspaceName: "Northstar", schedule: nowCloudSched, threadId: null },
        ],
        runs: [
          {
            id: "run_hist_local",
            workspaceId: "ws_north",
            workspaceName: "Northstar",
            kind: "scheduled",
            title: "Historical Local Run",
            status: "succeeded",
            updatedAt: "2026-12-21T00:01:00.000Z",
            summary: "Ran locally",
            error: null,
            scheduleId: "sched_now_cloud",
            target: "paired_desktop",
            environmentId: "env_custom_1",
            threadId: null,
          },
        ],
        operationsByKey: {},
        workspaceEnvironments: [customEnv],
        workspaceRepositories: [repoOe],
        deviceGrants: [],
        onRefresh: () => {},
        onTrigger: async () => {},
        onPause: async () => {},
        onResume: async () => {},
        onOpenThread: () => {},
      }),
    );
    assert.match(recentRunsHistoricalHtml, /Historical Local Run[\s\S]*?Core Stack/);
    assert.doesNotMatch(recentRunsHistoricalHtml, /Historical Local Run[\s\S]*?Business data only/);

    // ThreadCanvas: applyNamedEnvironmentSelection clears fromProjectDefault & draft escalation consent in both branches
    const applyEnvMatch = canvasSource.match(
      /async function applyNamedEnvironmentSelection[\s\S]*?maybeOfferProjectDefault\(env, previousEnvId\);/,
    );
    assert.ok(applyEnvMatch, "Expected applyNamedEnvironmentSelection definition in ThreadCanvas.tsx");
    assert.equal(
      (applyEnvMatch[0].match(/fromProjectDefault:\s*false/g) ?? []).length >= 2,
      true,
      "Both workspace-only and repo branches in applyNamedEnvironmentSelection must clear fromProjectDefault",
    );
    assert.equal(
      (applyEnvMatch[0].match(/clearDraftEscalationConfirmed\(\)/g) ?? []).length >= 2,
      true,
      "Both branches in applyNamedEnvironmentSelection must call clearDraftEscalationConfirmed()",
    );

    // 6. Milestone 2: AutomationsView scheduleAuthEvaluations & tightened fallback + SettingsView grant filtering
    const evSchedOk = { ...jsNodeSched, id: "sched_ev_ok", name: "Eval Ok" };
    const evSchedArch = { ...jsNodeSched, id: "sched_ev_arch", name: "Eval Archived" };
    const evSchedMiss = { ...jsNodeSched, id: "sched_ev_miss", name: "Eval Missing" };
    const evSchedScope = { ...jsNodeSched, id: "sched_ev_scope", name: "Eval Scope" };
    const evSchedMixed = { ...jsNodeSched, id: "sched_ev_mixed", name: "Eval Mixed" };

    const evalDrivenHtml = renderToStaticMarkup(
      createElement(AutomationsView, {
        workspaceName: "Northstar",
        activeMemberId: "mem_1",
        subNavIndex: 0,
        automations: [
          { workspaceId: "ws_north", workspaceName: "Northstar", schedule: evSchedOk, threadId: null },
          { workspaceId: "ws_north", workspaceName: "Northstar", schedule: evSchedArch, threadId: null },
          { workspaceId: "ws_north", workspaceName: "Northstar", schedule: evSchedMiss, threadId: null },
          { workspaceId: "ws_north", workspaceName: "Northstar", schedule: evSchedScope, threadId: null },
          { workspaceId: "ws_north", workspaceName: "Northstar", schedule: evSchedMixed, threadId: null },
        ],
        runs: [],
        operationsByKey: {},
        workspaceEnvironments: [customEnv],
        workspaceRepositories: [repoOe],
        deviceGrants: [],
        scheduleAuthEvaluations: {
          sched_ev_ok: {
            scheduleId: "sched_ev_ok",
            authorized: true,
            failClosedReason: null,
            boundEnvironmentId: "env_custom_1",
            matchedGrantIds: ["dg_1"],
          },
          sched_ev_arch: {
            scheduleId: "sched_ev_arch",
            authorized: false,
            failClosedReason: "archived",
            boundEnvironmentId: "env_deleted",
            matchedGrantIds: ["dg_2"],
          },
          sched_ev_miss: {
            scheduleId: "sched_ev_miss",
            authorized: false,
            failClosedReason: "checkout_missing",
            boundEnvironmentId: "env_custom_1",
            matchedGrantIds: ["dg_3"],
          },
          sched_ev_scope: {
            scheduleId: "sched_ev_scope",
            authorized: false,
            failClosedReason: "scope_violation",
            boundEnvironmentId: "env_custom_1",
            matchedGrantIds: ["dg_4"],
          },
          sched_ev_mixed: {
            scheduleId: "sched_ev_mixed",
            authorized: false,
            failClosedReason: "mixed_environments",
            boundEnvironmentId: null,
            matchedGrantIds: ["dg_5a", "dg_5b"],
          },
        },
        onRefresh: () => {},
        onTrigger: async () => {},
        onPause: async () => {},
        onResume: async () => {},
        onOpenThread: () => {},
      }),
    );
    assert.match(evalDrivenHtml, /Eval Ok[\s\S]*?Authorized on this Mac/);
    assert.match(evalDrivenHtml, /Eval Archived[\s\S]*?Environment archived — choose an active environment to resume\./);
    assert.match(evalDrivenHtml, /Eval Missing[\s\S]*?Environment unavailable — checkout missing/);
    assert.match(evalDrivenHtml, /Eval Scope[\s\S]*?Environment scope mismatch — re-authorize to resume\./);
    assert.match(evalDrivenHtml, /Eval Mixed[\s\S]*?Multiple environments authorized — re-authorize a single environment\./);

    // Fallback (without scheduleAuthEvaluations): legacy exact workingDir match & sibling worktree support
    const repoWithWorktree: WorkspaceRepositoryWithCheckout = {
      ...repoOe,
      checkouts: [
        repoOe.activeCheckout!,
        {
          ...repoOe.activeCheckout!,
          id: "chk_wt_feat",
          canonicalPath: "/repos/oe/.worktrees/feat-1",
          isPrimaryCheckout: false,
        },
      ],
    };
    const legacyExactSched = {
      ...baseSched,
      id: "sched_legacy_exact",
      name: "Legacy Exact",
      mode: "script" as const,
      executionTarget: "paired_desktop" as const,
      prompt: "",
      scriptConfig: {
        scriptPath: "/repos/oe/run.mjs",
        workingDir: "/repos/oe",
        timeoutMs: 60_000,
      },
    };
    const legacyMismatchSched = {
      ...baseSched,
      id: "sched_legacy_mismatch",
      name: "Legacy Mismatch",
      mode: "script" as const,
      executionTarget: "paired_desktop" as const,
      prompt: "",
      scriptConfig: {
        scriptPath: "/repos/oe/packages/cli/run.mjs",
        workingDir: "/repos/oe/packages/cli",
        timeoutMs: 60_000,
      },
    };
    const worktreeStepSched = {
      ...baseSched,
      id: "sched_wt_ok",
      name: "Worktree Sibling Ok",
      mode: "script" as const,
      executionTarget: "paired_desktop" as const,
      prompt: "",
      scriptConfig: {
        scriptPath: "/repos/oe/run.mjs",
        workingDir: "/repos/oe",
        timeoutMs: 60_000,
      },
    };
    const fallbackTightHtml = renderToStaticMarkup(
      createElement(AutomationsView, {
        workspaceName: "Northstar",
        activeMemberId: "mem_1",
        subNavIndex: 0,
        automations: [
          { workspaceId: "ws_north", workspaceName: "Northstar", schedule: legacyExactSched, threadId: null },
          { workspaceId: "ws_north", workspaceName: "Northstar", schedule: legacyMismatchSched, threadId: null },
          { workspaceId: "ws_north", workspaceName: "Northstar", schedule: worktreeStepSched, threadId: null },
        ],
        runs: [],
        operationsByKey: {},
        workspaceEnvironments: [customEnv],
        workspaceRepositories: [repoWithWorktree],
        deviceGrants: [
          {
            id: "dg_leg_ok",
            workspaceId: "ws_north",
            memberId: "mem_1",
            scheduleId: "sched_legacy_exact",
            commandIdentity: "node",
            workingDir: "/repos/oe",
            configVersion: "1",
            environmentId: null,
            status: "active",
            grantedAt: "2026-12-22T00:00:00.000Z",
            invalidatedAt: null,
          },
          {
            id: "dg_leg_bad",
            workspaceId: "ws_north",
            memberId: "mem_1",
            scheduleId: "sched_legacy_mismatch",
            commandIdentity: "node",
            workingDir: "/repos/oe",
            configVersion: "1",
            environmentId: null,
            status: "active",
            grantedAt: "2026-12-22T00:00:00.000Z",
            invalidatedAt: null,
          },
          {
            id: "dg_wt_ok",
            workspaceId: "ws_north",
            memberId: "mem_1",
            scheduleId: "sched_wt_ok",
            commandIdentity: "node",
            workingDir: "/repos/oe/.worktrees/feat-1",
            configVersion: "1",
            environmentId: "env_custom_1",
            status: "active",
            grantedAt: "2026-12-22T00:00:00.000Z",
            invalidatedAt: null,
          },
        ],
        onRefresh: () => {},
        onTrigger: async () => {},
        onPause: async () => {},
        onResume: async () => {},
        onOpenThread: () => {},
      }),
    );
    assert.match(fallbackTightHtml, /Legacy Exact[\s\S]*?Authorized on this Mac/);
    assert.match(fallbackTightHtml, /Legacy Mismatch[\s\S]*?Needs one-time authorization/);
    assert.match(fallbackTightHtml, /Worktree Sibling Ok[\s\S]*?Authorized on this Mac/);

    // SettingsView: Device Execution Grants filtered strictly by activeWorkspaceId & activeMemberId
    const settingsGrantsHtml = renderToStaticMarkup(
      createElement(SettingsView, {
        inTauri: true,
        localStatus: STOPPED_LOCAL,
        sidecarStatus: null,
        activeWorkspaceId: "ws_north",
        activeWorkspaceName: "Northstar",
        activeMemberId: "mem_1",
        workspaces: [],
        connections: [],
        providers: [],
        providerHealthById: {},
        providerUsageById: {},
        grantedFolders: [],
        workspaceRepositories: [repoOe],
        workspaceEnvironments: [customEnv],
        projectDefaultEnvironments: [],
        threads: [],
        cliProbes: [],
        providerOverrides: {},
        byokCredentials: [],
        deviceGrants: [
          {
            id: "dg_set_mine",
            workspaceId: "ws_north",
            memberId: "mem_1",
            scheduleId: "sched_visible_mine",
            commandIdentity: "claude",
            workingDir: "/repos/oe",
            configVersion: "1",
            environmentId: "env_custom_1",
            status: "active",
            grantedAt: "2026-12-22T00:00:00.000Z",
            invalidatedAt: null,
          },
          {
            id: "dg_set_other_mem",
            workspaceId: "ws_north",
            memberId: "mem_other",
            scheduleId: "sched_hidden_mem",
            commandIdentity: "claude",
            workingDir: "/repos/oe",
            configVersion: "1",
            environmentId: "env_custom_1",
            status: "active",
            grantedAt: "2026-12-22T00:00:00.000Z",
            invalidatedAt: null,
          },
          {
            id: "dg_set_other_ws",
            workspaceId: "ws_other",
            memberId: "mem_1",
            scheduleId: "sched_hidden_ws",
            commandIdentity: "claude",
            workingDir: "/repos/oe",
            configVersion: "1",
            environmentId: "env_custom_1",
            status: "active",
            grantedAt: "2026-12-22T00:00:00.000Z",
            invalidatedAt: null,
          },
        ],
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
        onRefreshUsage: async () => {},
        onRefreshDeviceGrants: async () => {},
        onGrantDeviceExecution: async () => {},
        onRevokeDeviceExecution: async () => {},
        onSaveNotificationPrefs: async () => {},
        onSaveByokCredential: async () => {},
        onDeleteByokCredential: async () => {},
      }),
    );
    assert.match(settingsGrantsHtml, /sched_visible_mine/);
    assert.doesNotMatch(settingsGrantsHtml, /sched_hidden_mem/);
    assert.doesNotMatch(settingsGrantsHtml, /sched_hidden_ws/);
  });

  it("renders backend-accurate secret storage copy and recovery controls without false Keychain or Will Provision claims", () => {
    const recoveryLocalStatus: LocalModeStatus = {
      ...STOPPED_LOCAL,
      initialized: true,
      hasLocalKeys: false,
      secretStorageBackend: "local_file",
      secretStorageState: "recovery_required",
      secretStorageMessage:
        "Existing PostgreSQL cluster found, but keys are absent in local secret vault (0600).",
    };

    const recoverySettingsHtml = renderToStaticMarkup(
      createElement(SettingsView, {
        inTauri: true,
        localStatus: recoveryLocalStatus,
        sidecarStatus: null,
        activeWorkspaceId: "ws_north",
        workspaces: [],
        connections: [],
        providers: [],
        providerHealthById: {},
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
        onRefreshUsage: async () => {},
        onRefreshDeviceGrants: async () => {},
        onGrantDeviceExecution: async () => {},
        onRevokeDeviceExecution: async () => {},
        onSaveNotificationPrefs: async () => {},
        onSaveByokCredential: async () => {},
        onDeleteByokCredential: async () => {},
        onImportLegacyKeychain: async () => {},
        onResetSecretStorageRecovery: async () => {},
      }),
    );

    // Local file vault recovery state: never falsely shows "Will Provision" or "Save to Keychain"
    assert.match(recoverySettingsHtml, /Local secret vault \(0600, dev\/unsigned\): Recovery required/);
    assert.doesNotMatch(recoverySettingsHtml, /Will Provision/);
    assert.match(recoverySettingsHtml, /Import Existing Keychain Secrets/);
    assert.match(recoverySettingsHtml, /Reset Secret Storage Recovery\.\.\./);
    assert.match(recoverySettingsHtml, /Save to Local Vault/);
    assert.doesNotMatch(recoverySettingsHtml, /Save to Keychain/);
    assert.match(recoverySettingsHtml, /once or once per legacy item/);

    // Data Protection Keychain ready state renders exact Apple backend name
    const dpReadyHtml = renderToStaticMarkup(
      createElement(SettingsView, {
        inTauri: true,
        localStatus: {
          ...STOPPED_LOCAL,
          secretStorageBackend: "data_protection_keychain",
          secretStorageState: "ready",
          secretStorageMessage: null,
        },
        sidecarStatus: null,
        activeWorkspaceId: "ws_north",
        workspaces: [],
        connections: [],
        providers: [],
        providerHealthById: {},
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
        onRefreshUsage: async () => {},
        onRefreshDeviceGrants: async () => {},
        onGrantDeviceExecution: async () => {},
        onRevokeDeviceExecution: async () => {},
        onSaveNotificationPrefs: async () => {},
        onSaveByokCredential: async () => {},
        onDeleteByokCredential: async () => {},
      }),
    );
    assert.match(dpReadyHtml, /macOS Data Protection Keychain: Ready/);
    assert.match(dpReadyHtml, /Save to Keychain/);

    // PairWorkspaceModal reflects active backend honestly
    const pairLocalVaultHtml = renderToStaticMarkup(
      createElement(PairWorkspaceModal, {
        open: true,
        initialMode: "advanced",
        inTauri: true,
        pairBusy: false,
        secretStorageBackend: "local_file",
        onClose: () => {},
        onStartOAuth: () => {},
        onSubmitManualPair: async () => {},
      }),
    );
    assert.match(
      pairLocalVaultHtml,
      /Personal AI Token \(stored in Local secret vault \(0600, dev\/unsigned\)\)/,
    );
    assert.doesNotMatch(pairLocalVaultHtml, /stored in OS Keychain/);
  });
});
