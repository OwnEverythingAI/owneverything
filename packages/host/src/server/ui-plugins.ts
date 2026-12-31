import { randomUUID } from "node:crypto";
import {
  UI_PLUGIN_CURRENT_SDK_VERSION,
  UiPluginBridgeActionRequest,
  validateUiPluginSource,
} from "@owneverything/contracts";
import {
  ActionError,
  APP_MANAGE,
  intersectAllowedActions,
  loadUiPluginRevisionForHost,
  validateUiPluginCapabilitiesAgainstRegistry,
  type Principal,
} from "@owneverything/core";
import { AccessError } from "@owneverything/core/auth";
import { z } from "zod";
import { actionErrorResponse, readJson } from "./http.ts";
import type { Workspace } from "./workspace.ts";

/**
 * Strict opaque-origin sandbox CSP for Runtime UI Plugin frames (ADR 0107).
 * Nonces are deliberately omitted: plugin code can read `script.nonce` to
 * authorize external script/module/style loads, and nonces disable inline
 * `style=""` attributes. `allow-forms` is included so `<form onsubmit>` works
 * in Chromium while `form-action 'none'` prevents form navigation exfiltration.
 */
export const UI_PLUGIN_FRAME_CSP =
  "sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'self'";

export const UI_PLUGIN_MAX_ACTION_REQUEST_BYTES = 64 * 1024;
export const UI_PLUGIN_MAX_ACTION_RESPONSE_BYTES = 256 * 1024;
export const UI_PLUGIN_RATE_LIMIT_WINDOW_MS = 60_000;
export const UI_PLUGIN_RATE_LIMIT_MAX_CALLS = 60;
export const UI_PLUGIN_USER_RATE_LIMIT_MAX_CALLS = 120;
export const UI_PLUGIN_MAX_CONCURRENT_CALLS = 6;
export const UI_PLUGIN_USER_MAX_CONCURRENT_CALLS = 12;
const MAX_RATE_BUCKETS = 4096;

interface RateBucket {
  timestamps: number[];
  inFlight: number;
  lastSeenMs: number;
}

const actionRateBuckets = new Map<string, RateBucket>();
let lastRateSweepMs = 0;

export function resetUiPluginRateLimitsForTests(): void {
  actionRateBuckets.clear();
  lastRateSweepMs = 0;
}

export function getUiPluginRateBucketCountForTests(): number {
  return actionRateBuckets.size;
}

function sweepExpiredRateBuckets(nowMs: number, force = false): void {
  if (!force && nowMs - lastRateSweepMs < 15_000 && actionRateBuckets.size < MAX_RATE_BUCKETS) {
    return;
  }
  lastRateSweepMs = nowMs;
  const cutoff = nowMs - UI_PLUGIN_RATE_LIMIT_WINDOW_MS;
  for (const [key, bucket] of actionRateBuckets) {
    if (bucket.inFlight === 0 && bucket.lastSeenMs <= cutoff) {
      actionRateBuckets.delete(key);
    }
  }
  if (actionRateBuckets.size >= MAX_RATE_BUCKETS) {
    // Evict oldest idle entries to keep memory strictly bounded.
    const idle = [...actionRateBuckets.entries()]
      .filter(([, b]) => b.inFlight === 0)
      .sort((a, b) => a[1].lastSeenMs - b[1].lastSeenMs);
    const toRemove = Math.max(1, actionRateBuckets.size - Math.floor(MAX_RATE_BUCKETS * 0.75));
    for (let i = 0; i < Math.min(toRemove, idle.length); i += 1) {
      actionRateBuckets.delete(idle[i]![0]);
    }
  }
}

function acquireRateSlot(
  bucketKey: string,
  limits: { maxCalls: number; maxConcurrent: number },
  nowMs = Date.now(),
): { ok: true; release: () => void } | { ok: false; retryAfterSeconds: number } {
  sweepExpiredRateBuckets(nowMs);
  let bucket = actionRateBuckets.get(bucketKey);
  if (!bucket) {
    if (actionRateBuckets.size >= MAX_RATE_BUCKETS) {
      sweepExpiredRateBuckets(nowMs, true);
    }
    bucket = { timestamps: [], inFlight: 0, lastSeenMs: nowMs };
    actionRateBuckets.set(bucketKey, bucket);
  }
  const cutoff = nowMs - UI_PLUGIN_RATE_LIMIT_WINDOW_MS;
  bucket.timestamps = bucket.timestamps.filter((ts) => ts > cutoff);
  bucket.lastSeenMs = nowMs;
  if (bucket.inFlight >= limits.maxConcurrent) {
    return { ok: false, retryAfterSeconds: 2 };
  }
  if (bucket.timestamps.length >= limits.maxCalls) {
    const oldest = bucket.timestamps[0] ?? nowMs;
    const waitMs = Math.max(1000, oldest + UI_PLUGIN_RATE_LIMIT_WINDOW_MS - nowMs);
    return { ok: false, retryAfterSeconds: Math.ceil(waitMs / 1000) };
  }
  bucket.timestamps.push(nowMs);
  bucket.inFlight += 1;
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      const current = actionRateBuckets.get(bucketKey);
      if (!current) return;
      current.inFlight = Math.max(0, current.inFlight - 1);
      const releaseCutoff = Date.now() - UI_PLUGIN_RATE_LIMIT_WINDOW_MS;
      current.timestamps = current.timestamps.filter((ts) => ts > releaseCutoff);
      if (current.inFlight === 0 && current.timestamps.length === 0) {
        actionRateBuckets.delete(bucketKey);
      }
    },
  };
}

/**
 * OwnEverything design-system token sheet injected into sandboxed UI plugin
 * frames so dashboards inherit native light/dark colors, type, and radii.
 */
const SANDBOX_DESIGN_TOKENS_CSS = `
:root {
  --bg: #ffffff;
  --sidebar: #f8f8f9;
  --card: #ffffff;
  --raised: #ffffff;
  --hover: #f1f1f3;
  --press: #e8e8eb;
  --selected: #edf0fc;
  --border: #e9e9ec;
  --border-strong: #d9d9de;
  --text: #1b1c20;
  --muted: #62646e;
  --faint: #6e707c;
  --accent: #4a5bd1;
  --accent-hover: #3f4fc0;
  --primary: #4a5bd1;
  --primary-hover: #3f4fc0;
  --primary-text: #ffffff;
  --danger: #c2412d;
  --danger-soft: #fcefec;
  --success: #2a7a52;
  --success-soft: #e7f4ec;
  --warn: #96600b;
  --warn-soft: #fbf2df;
  --hue-gray: #9a9ca6;
  --hue-blue: #5b8def;
  --hue-purple: #8d7fd6;
  --hue-amber: #d19a2e;
  --hue-green: #4fa37c;
  --hue-red: #d8604d;
  --font-sans: Inter, system-ui, -apple-system, "Segoe UI", sans-serif;
  --font-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  --text-xs: 11px;
  --text-sm: 12px;
  --text-base: 13px;
  --text-md: 14px;
  --text-lg: 16px;
  --text-xl: 20px;
  --text-2xl: 24px;
  --r-sm: 4px;
  --r-md: 6px;
  --r-lg: 8px;
  --r-xl: 12px;
  --control-h-sm: 24px;
  --control-h: 28px;
  --control-h-lg: 32px;
  --shadow-sm: 0 1px 2px rgb(16 17 26 / 0.05);
  color-scheme: light;
}
:root[data-theme="dark"] {
  --bg: #18191c;
  --sidebar: #131417;
  --card: #1e1f23;
  --raised: #222328;
  --hover: #232429;
  --press: #2b2c33;
  --selected: #262b45;
  --border: #2a2b31;
  --border-strong: #383a41;
  --text: #ececef;
  --muted: #9d9fa9;
  --faint: #888a94;
  --accent: #93a2fa;
  --accent-hover: #a9b5fb;
  --primary: #5766dc;
  --primary-hover: #4c5bd2;
  --primary-text: #ffffff;
  --danger: #f0806c;
  --danger-soft: #3a211d;
  --success: #6fcf9b;
  --success-soft: #1c3327;
  --warn: #e3b55f;
  --warn-soft: #3a2f18;
  --hue-gray: #7d808b;
  --hue-blue: #6f9bf2;
  --hue-purple: #9d90e3;
  --hue-amber: #d9a441;
  --hue-green: #5db58b;
  --hue-red: #e2705d;
  --shadow-sm: 0 1px 2px rgb(0 0 0 / 0.3);
  color-scheme: dark;
}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  font-size: var(--text-base);
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
#oe-root {
  min-height: 100vh;
  padding: 20px 24px 40px;
}
button, input, select, textarea {
  font: inherit;
  color: inherit;
}
button {
  cursor: pointer;
  border: 1px solid var(--border-strong);
  background: var(--card);
  border-radius: var(--r-md);
  padding: 5px 10px;
  font-size: var(--text-sm);
  font-weight: 500;
}
button:hover { background: var(--hover); }
button.primary {
  background: var(--primary);
  border-color: var(--primary);
  color: var(--primary-text);
}
button.primary:hover { background: var(--primary-hover); }
input, select, textarea {
  border: 1px solid var(--border-strong);
  background: var(--bg);
  border-radius: var(--r-md);
  padding: 6px 10px;
  font-size: var(--text-base);
}
`;

/**
 * Host-audited sandbox bridge SDK (`window.oe`, SDK v1) + tiny frozen zero-dep
 * DOM/SVG helper (`window.oe.ui`). Communicates strictly over the transferred
 * MessageChannel port delivered by the parent shell on initial `load`.
 */
const SANDBOX_BRIDGE_SDK_V1 = `
(function () {
  var port = null;
  var initialized = false;
  var nextId = 1;
  var pending = new Map();
  var queued = [];
  var refreshListeners = new Set();
  var themeListeners = new Set();
  var resolveReady;
  var readyPromise = new Promise(function (resolve) { resolveReady = resolve; });
  var currentContext = Object.freeze({
    pluginId: "",
    slug: "",
    revisionId: "",
    sdkVersion: ${UI_PLUGIN_CURRENT_SDK_VERSION},
    previewMode: "synthetic",
    viewerRole: "viewer",
    theme: "light",
    capabilities: { actions: [] }
  });

  function applyTheme(theme) {
    if (theme === "dark" || theme === "light") {
      document.documentElement.dataset.theme = theme;
    }
  }

  function handlePortMessage(event) {
    var msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "oe:action:result") {
      var entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.result);
      else {
        var err = new Error(
          msg.error && typeof msg.error.message === "string"
            ? msg.error.message
            : "Action failed"
        );
        err.status = msg.error && typeof msg.error.status === "number" ? msg.error.status : 500;
        entry.reject(err);
      }
      return;
    }
    if (msg.type === "oe:refresh") {
      var scope = Object.freeze({ module: String(msg.module || "") });
      refreshListeners.forEach(function (fn) {
        try { fn(scope); } catch (_) {}
      });
      return;
    }
    if (msg.type === "oe:theme") {
      var nextTheme = msg.theme === "dark" ? "dark" : "light";
      applyTheme(nextTheme);
      themeListeners.forEach(function (fn) {
        try { fn(nextTheme); } catch (_) {}
      });
    }
  }

  function flushQueue() {
    if (!port) return;
    while (queued.length > 0) {
      port.postMessage(queued.shift());
    }
  }

  window.addEventListener("message", function (event) {
    if (initialized) return;
    if (event.source !== window.parent) return;
    var msg = event.data;
    if (!msg || typeof msg !== "object" || msg.type !== "oe:init") return;
    if (!event.ports || !event.ports[0]) return;
    initialized = true;
    port = event.ports[0];
    port.onmessage = handlePortMessage;
    if (typeof port.start === "function") port.start();
    if (msg.context && typeof msg.context === "object") {
      currentContext = Object.freeze(Object.assign({}, currentContext, msg.context));
    }
    applyTheme(msg.theme || currentContext.theme);
    resolveReady(currentContext);
    flushQueue();
  });

  function sendOrQueue(message) {
    if (port) port.postMessage(message);
    else queued.push(message);
  }

  var SVG_NS = "http://www.w3.org/2000/svg";

  function appendChild(parent, child) {
    if (child === null || child === undefined || child === false || child === true) return;
    if (Array.isArray(child)) {
      for (var i = 0; i < child.length; i += 1) appendChild(parent, child[i]);
      return;
    }
    if (child instanceof Node) {
      parent.appendChild(child);
      return;
    }
    parent.appendChild(document.createTextNode(String(child)));
  }

  function createEl(ns, tag, props) {
    var el = ns ? document.createElementNS(ns, tag) : document.createElement(tag);
    if (props && typeof props === "object") {
      var keys = Object.keys(props);
      for (var i = 0; i < keys.length; i += 1) {
        var key = keys[i];
        var val = props[key];
        if (val === null || val === undefined || val === false) continue;
        if (key === "className" || key === "class") {
          el.setAttribute("class", String(val));
        } else if (key === "style" && typeof val === "object") {
          var sKeys = Object.keys(val);
          for (var j = 0; j < sKeys.length; j += 1) {
            el.style[sKeys[j]] = String(val[sKeys[j]]);
          }
        } else if (key.indexOf("on") === 0 && typeof val === "function") {
          el.addEventListener(key.slice(2).toLowerCase(), val);
        } else if (key === "value" && ("value" in el)) {
          el.value = String(val);
        } else if (key === "checked" && ("checked" in el)) {
          el.checked = Boolean(val);
        } else if (val === true) {
          el.setAttribute(key, "");
        } else {
          el.setAttribute(key, String(val));
        }
      }
    }
    for (var c = 3; c < arguments.length; c += 1) {
      appendChild(el, arguments[c]);
    }
    return el;
  }

  var ui = Object.freeze({
    h: function (tag, props) {
      var args = [tag === "svg" ? SVG_NS : null, tag, props];
      for (var i = 2; i < arguments.length; i += 1) args.push(arguments[i]);
      return createEl.apply(null, args);
    },
    svg: function (tag, props) {
      var args = [SVG_NS, tag, props];
      for (var i = 2; i < arguments.length; i += 1) args.push(arguments[i]);
      return createEl.apply(null, args);
    },
    clear: function (node) {
      if (!node) return;
      while (node.firstChild) node.removeChild(node.firstChild);
    },
    mount: function (node) {
      if (!node) return;
      while (node.firstChild) node.removeChild(node.firstChild);
      for (var i = 1; i < arguments.length; i += 1) appendChild(node, arguments[i]);
    }
  });

  var oe = Object.freeze({
    get context() { return currentContext; },
    ready: readyPromise,
    action: function (actionName, input, opts) {
      return new Promise(function (resolve, reject) {
        var id = nextId++;
        pending.set(id, { resolve: resolve, reject: reject });
        sendOrQueue({
          type: "oe:action",
          id: id,
          action: String(actionName),
          input: input === undefined ? {} : input,
          idempotencyKey: opts && typeof opts.idempotencyKey === "string" ? opts.idempotencyKey : undefined
        });
      });
    },
    onRefresh: function (listener) {
      if (typeof listener !== "function") return function () {};
      refreshListeners.add(listener);
      return function () { refreshListeners.delete(listener); };
    },
    navigate: function (target) {
      if (!target || typeof target !== "object") return;
      if (
        typeof navigator !== "undefined" &&
        navigator.userActivation &&
        !navigator.userActivation.isActive
      ) {
        return;
      }
      sendOrQueue({ type: "oe:navigate", target: target });
    },
    onThemeChange: function (listener) {
      if (typeof listener !== "function") return function () {};
      themeListeners.add(listener);
      return function () { themeListeners.delete(listener); };
    },
    ui: ui
  });

  Object.defineProperty(window, "oe", {
    value: oe,
    writable: false,
    configurable: false,
    enumerable: true
  });
})();
`;

export function buildUiPluginFrameHtml(input: {
  title: string;
  cssBody: string;
  jsBody: string;
  sdkVersion?: number;
}): string {
  const check = validateUiPluginSource(input.jsBody, input.cssBody);
  if (!check.ok) {
    throw new ActionError(
      "INVALID_INPUT",
      check.error ?? "Invalid UI plugin source",
    );
  }
  const safeTitle = input.title
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${safeTitle}</title>`,
    `<style>${SANDBOX_DESIGN_TOKENS_CSS}</style>`,
    input.cssBody.trim().length > 0 ? `<style>${input.cssBody}</style>` : "",
    "</head>",
    "<body>",
    '<div id="oe-root"></div>',
    `<script>${SANDBOX_BRIDGE_SDK_V1}</script>`,
    `<script type="module">${input.jsBody}</script>`,
    "</body>",
    "</html>",
  ]
    .filter(Boolean)
    .join("\n");
}

function rejectBearerOnSessionOnlyEndpoint(request: Request): void {
  if (request.headers.get("authorization")) {
    throw new AccessError(
      403,
      "UI plugin endpoints require a browser session cookie and do not accept bearer tokens",
    );
  }
}

/**
 * Plain 404 for unmatched `/api/ui-plugins/*` subpaths so an iframe navigating
 * to a bogus `/api/ui-plugins/x/y` URL never falls through to the app root
 * auth redirect to `/login` (ADR 0107).
 */
export function handleUiPluginNotFound(): Response {
  return new Response("Not found", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });
}

function isSensitiveAuthRoute(pathname: string): boolean {
  return (
    pathname === "/login" ||
    pathname.startsWith("/login/") ||
    pathname === "/setup" ||
    pathname.startsWith("/setup/") ||
    pathname === "/oauth" ||
    pathname.startsWith("/oauth/")
  );
}

/**
 * Adds a baseline path-scoped `frame-src` CSP header to HTML document responses
 * so sandboxed UI plugin frames (ADR 0107) cannot navigate themselves to `/login`
 * or external origins while still permitting `srcDoc` email previews. Also sets
 * `frame-ancestors 'none'` on auth/login pages and blocks any 3xx redirect
 * under `/api/ui-plugins/*` from bouncing a sandboxed iframe to `/login`.
 */
export function applyHostFrameSrcCsp(
  request: Request,
  response: Response,
  options?: { configuredBaseUrl?: string | undefined },
): Response {
  let reqUrl: URL;
  try {
    reqUrl = new URL(request.url);
  } catch {
    return response;
  }

  // Defense-in-depth: never allow unmatched `/api/ui-plugins/*` paths to 3xx
  // redirect into `/login` (which would bypass path-scoped `frame-src`).
  if (
    reqUrl.pathname.startsWith("/api/ui-plugins/") &&
    response.status >= 300 &&
    response.status < 400
  ) {
    return handleUiPluginNotFound();
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("text/html")) return response;

  const existing = response.headers.get("content-security-policy") ?? "";
  // Do not alter already-sandboxed UI plugin frame documents.
  if (/(?:^|;)\s*sandbox(?:\s|;|$)/i.test(existing)) return response;

  let origin = reqUrl.origin;
  if (options?.configuredBaseUrl) {
    try {
      origin = new URL(options.configuredBaseUrl).origin;
    } catch {
      origin = reqUrl.origin;
    }
  }

  const directives: string[] = existing.trim()
    ? [existing.trim().replace(/;+$/, "")]
    : [];
  if (!/(?:^|;)\s*frame-src(?:\s|;|$)/i.test(existing)) {
    directives.push(`frame-src ${origin}/api/ui-plugins/`);
  }
  if (
    isSensitiveAuthRoute(reqUrl.pathname) &&
    !/(?:^|;)\s*frame-ancestors(?:\s|;|$)/i.test(existing)
  ) {
    directives.push("frame-ancestors 'none'");
  }
  if (directives.length === 0) return response;

  const nextCsp = directives.join("; ");
  if (nextCsp === existing) return response;
  const headers = new Headers(response.headers);
  headers.set("Content-Security-Policy", nextCsp);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * `GET /api/ui-plugins/:pluginId/revisions/:revisionId/frame`
 * Serves an immutable UI plugin revision inside a double-sandboxed opaque frame.
 */
export async function handleUiPluginFrame(
  request: Request,
  workspace: Workspace,
  params: { pluginId: string; revisionId: string },
): Promise<Response> {
  try {
    if (!workspace) {
      throw new AccessError(404, "UI plugins are disabled in demo mode");
    }
    if (request.method.toUpperCase() !== "GET") {
      return new Response("Method not allowed", { status: 405 });
    }
    rejectBearerOnSessionOnlyEndpoint(request);
    if (!request.headers.get("cookie")) {
      throw new AccessError(401, "Sign in to continue");
    }
    // Fail closed on cross-site/self-reload requests or direct top-level visits.
    const secFetchSite = request.headers
      .get("sec-fetch-site")
      ?.trim()
      .toLowerCase();
    if (secFetchSite !== "same-origin") {
      throw new AccessError(
        403,
        "UI plugin frames must be loaded from a same-origin workspace shell",
      );
    }
    const secFetchDest = request.headers
      .get("sec-fetch-dest")
      ?.trim()
      .toLowerCase();
    if (secFetchDest && secFetchDest !== "iframe") {
      throw new AccessError(
        403,
        "UI plugin frames must be loaded inside a sandboxed iframe",
      );
    }

    const principal = await workspace.principal(request.headers);
    const loaded = await loadUiPluginRevisionForHost(
      workspace.platform.db,
      principal.organizationId,
      params.pluginId,
      params.revisionId,
    );
    if (!loaded) {
      throw new AccessError(404, "UI plugin revision not found");
    }

    const url = new URL(request.url);
    const previewMode = url.searchParams.get("preview");
    const isActiveApproved =
      loaded.plugin.enabled &&
      loaded.plugin.activeRevisionId === loaded.revision.id &&
      loaded.revision.status === "approved";

    if (isActiveApproved) {
      if (!principal.permissions.includes("member:read")) {
        throw new AccessError(403, "Missing permission to view UI plugins");
      }
    } else if (
      loaded.revision.status === "draft" &&
      previewMode === "synthetic"
    ) {
      if (!principal.permissions.includes(APP_MANAGE)) {
        throw new AccessError(
          403,
          "Only workspace owners may preview unapproved draft revisions",
        );
      }
    } else {
      throw new AccessError(404, "UI plugin revision is not active");
    }

    const html = buildUiPluginFrameHtml({
      title: loaded.plugin.name,
      cssBody: loaded.revision.cssBody,
      jsBody: loaded.revision.jsBody,
      sdkVersion: loaded.revision.sdkVersion,
    });

    return new Response(html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": UI_PLUGIN_FRAME_CSP,
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "private, no-store",
        Vary: "Cookie",
      },
    });
  } catch (error) {
    const status =
      error instanceof AccessError
        ? error.status
        : error instanceof ActionError
          ? 400
          : 500;
    const message =
      error instanceof AccessError || error instanceof ActionError
        ? error.message
        : "Unable to load UI plugin frame";
    return new Response(message, {
      status,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    });
  }
}

/**
 * `POST /api/ui-plugins/:pluginId/actions`
 * Server-enforced scoped action bridge for approved, enabled Runtime UI Plugins.
 */
export async function handleUiPluginAction(
  request: Request,
  workspace: Workspace,
  params: { pluginId: string },
): Promise<Response> {
  let releaseUserSlot: (() => void) | null = null;
  let releasePluginSlot: (() => void) | null = null;
  try {
    if (!workspace) {
      throw new AccessError(404, "UI plugins are disabled in demo mode");
    }
    rejectBearerOnSessionOnlyEndpoint(request);
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(workspace.config.baseURL).origin) {
      throw new AccessError(403, "Untrusted request origin");
    }
    if (!request.headers.get("cookie")) {
      throw new AccessError(401, "Sign in to continue");
    }

    const viewerPrincipal = await workspace.principal(request.headers);
    if (viewerPrincipal.actor.kind !== "user") {
      throw new AccessError(403, "UI plugin actions require a signed-in user");
    }

    // Apply bounded per-user limit first (before allocating any per-plugin bucket)
    // so fabricated plugin IDs cannot bypass rate limiting or grow memory.
    const userRateKey = `u:${viewerPrincipal.organizationId}:${viewerPrincipal.actor.id}`;
    const userSlot = acquireRateSlot(userRateKey, {
      maxCalls: UI_PLUGIN_USER_RATE_LIMIT_MAX_CALLS,
      maxConcurrent: UI_PLUGIN_USER_MAX_CONCURRENT_CALLS,
    });
    if (!userSlot.ok) {
      return Response.json(
        { error: "UI plugin action rate limit exceeded; retry shortly" },
        {
          status: 429,
          headers: {
            "Cache-Control": "no-store",
            "Retry-After": String(userSlot.retryAfterSeconds),
          },
        },
      );
    }
    releaseUserSlot = userSlot.release;

    const rawBody = await readJson(request, UI_PLUGIN_MAX_ACTION_REQUEST_BYTES);
    const body = UiPluginBridgeActionRequest.parse(rawBody);

    const loaded = await loadUiPluginRevisionForHost(
      workspace.platform.db,
      viewerPrincipal.organizationId,
      params.pluginId,
      body.revisionId,
    );
    if (
      !loaded ||
      !loaded.plugin.enabled ||
      loaded.plugin.activeRevisionId !== loaded.revision.id ||
      loaded.revision.status !== "approved"
    ) {
      throw new AccessError(
        403,
        "UI plugin revision is not active or approved for live actions",
      );
    }

    const pluginRateKey = `p:${viewerPrincipal.organizationId}:${viewerPrincipal.actor.id}:${loaded.plugin.id}`;
    const pluginSlot = acquireRateSlot(pluginRateKey, {
      maxCalls: UI_PLUGIN_RATE_LIMIT_MAX_CALLS,
      maxConcurrent: UI_PLUGIN_MAX_CONCURRENT_CALLS,
    });
    if (!pluginSlot.ok) {
      return Response.json(
        { error: "UI plugin action rate limit exceeded; retry shortly" },
        {
          status: 429,
          headers: {
            "Cache-Control": "no-store",
            "Retry-After": String(pluginSlot.retryAfterSeconds),
          },
        },
      );
    }
    releasePluginSlot = pluginSlot.release;

    const capabilities = loaded.revision.capabilitiesJson ?? { actions: [] };
    validateUiPluginCapabilitiesAgainstRegistry(
      workspace.platform.actions,
      capabilities,
    );
    const declaredActionNames = capabilities.actions.map((g) => g.action);
    if (!declaredActionNames.includes(body.action)) {
      throw new ActionError(
        "FORBIDDEN",
        `Action "${body.action}" is not granted to this UI plugin revision`,
      );
    }

    const actionDef = workspace.platform.actions.get(body.action);
    const effectiveIdempotencyKey = actionDef.mutation
      ? (body.idempotencyKey ?? `auto:${randomUUID()}`)
      : undefined;

    const scopedPrincipal: Principal = {
      ...viewerPrincipal,
      actor: {
        kind: "user",
        id: viewerPrincipal.actor.id,
        uiPlugin: {
          pluginId: loaded.plugin.id,
          revisionId: loaded.revision.id,
          contentSha256: loaded.revision.contentSha256,
        },
      },
      allowedActions: intersectAllowedActions(
        viewerPrincipal.allowedActions,
        declaredActionNames,
      ),
      uiPluginCapabilities: capabilities.actions,
    };

    const result = await workspace.platform.runtime.execute(
      body.action,
      body.input,
      scopedPrincipal,
      effectiveIdempotencyKey,
    );

    const serialized = JSON.stringify({ result });
    if (
      new TextEncoder().encode(serialized).byteLength >
      UI_PLUGIN_MAX_ACTION_RESPONSE_BYTES
    ) {
      return Response.json(
        { error: "UI plugin action response exceeded maximum size limit" },
        { status: 413, headers: { "Cache-Control": "no-store", Vary: "Origin" } },
      );
    }

    return new Response(serialized, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        Vary: "Origin",
      },
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return Response.json(
        { error: error.issues[0]?.message ?? "Invalid UI plugin action payload" },
        { status: 400, headers: { "Cache-Control": "no-store", Vary: "Origin" } },
      );
    }
    return actionErrorResponse(error);
  } finally {
    releasePluginSlot?.();
    releaseUserSlot?.();
  }
}
