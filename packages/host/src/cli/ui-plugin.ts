import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import {
  PendingApprovalOutcome,
  UI_PLUGIN_CURRENT_SDK_VERSION,
  UiPluginManifestFile,
  UiPluginSlug,
  canonicalUiPluginRevisionPayload,
  isReservedUiPluginSlug,
  validateUiPluginSource,
  type UiPluginCapabilities,
} from "@owneverything/contracts";
import {
  UI_PLUGIN_FRAME_CSP,
  buildUiPluginFrameHtml,
} from "../server/ui-plugins.ts";
import { createSyntheticUiPluginSession } from "../ui-plugin-synthetic.ts";

export interface LoadedUiPluginFolder {
  readonly dir: string;
  readonly manifest: UiPluginManifestFile;
  readonly jsBody: string;
  readonly cssBody: string;
  readonly byteSize: number;
  readonly contentSha256: string;
}

function resolveContainedFile(rootDir: string, relativePath: string): string {
  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(absRoot, relativePath);
  if (absTarget !== absRoot && !absTarget.startsWith(`${absRoot}${path.sep}`)) {
    throw new Error(`Path "${relativePath}" escapes the plugin directory`);
  }
  return absTarget;
}

/** Reads, validates, and hashes a local UI plugin directory (`plugin.json` + JS + CSS). */
export function loadUiPluginFolder(dir: string): LoadedUiPluginFolder {
  const absDir = path.resolve(dir);
  const manifestPath = path.join(absDir, "plugin.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing plugin.json in ${absDir}`);
  }
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw new Error(
      `Invalid JSON in ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const manifest = UiPluginManifestFile.parse(rawManifest);
  if (isReservedUiPluginSlug(manifest.slug)) {
    throw new Error(`Plugin slug "${manifest.slug}" is reserved`);
  }

  const jsPath = resolveContainedFile(absDir, manifest.entry);
  if (!existsSync(jsPath)) {
    throw new Error(`Entry file "${manifest.entry}" not found in ${absDir}`);
  }
  const jsBody = readFileSync(jsPath, "utf8");

  const cssPath = resolveContainedFile(absDir, manifest.styles);
  const cssBody = existsSync(cssPath) ? readFileSync(cssPath, "utf8") : "";

  const sourceCheck = validateUiPluginSource(jsBody, cssBody);
  if (!sourceCheck.ok) {
    throw new Error(sourceCheck.error ?? "Invalid UI plugin source");
  }

  const contentSha256 = createHash("sha256")
    .update(
      canonicalUiPluginRevisionPayload({
        sdkVersion: manifest.sdkVersion,
        capabilities: manifest.capabilities,
        cssBody,
        jsBody,
        proposedName: manifest.name,
        proposedDescription: manifest.description,
        proposedIcon: manifest.icon,
      }),
    )
    .digest("hex");

  return {
    dir: absDir,
    manifest,
    jsBody,
    cssBody,
    byteSize: sourceCheck.byteSize,
    contentSha256,
  };
}

export interface InitUiPluginOptions {
  readonly slug: string;
  readonly name: string;
  readonly description?: string;
  readonly force?: boolean;
}

/** Scaffolds a ready-to-run local UI plugin folder (`plugin.json`, `index.js`, `styles.css`, `README.md`). */
export function initUiPluginFolder(
  dir: string,
  options: InitUiPluginOptions,
): { dir: string; files: string[] } {
  const slug = UiPluginSlug.parse(options.slug);
  if (isReservedUiPluginSlug(slug)) {
    throw new Error(`Slug "${slug}" is reserved`);
  }
  const absDir = path.resolve(dir);
  mkdirSync(absDir, { recursive: true });

  const manifest: UiPluginManifestFile = {
    slug,
    name: options.name.trim() || slug,
    description:
      options.description?.trim() ??
      "Custom sandboxed dashboard built for OwnEverything.",
    icon: "chart",
    sdkVersion: UI_PLUGIN_CURRENT_SDK_VERSION,
    summary: "Initial draft",
    capabilities: {
      actions: [],
    },
    entry: "index.js",
    styles: "styles.css",
  };

  const files: Array<{ name: string; content: string }> = [
    {
      name: "plugin.json",
      content: `${JSON.stringify(manifest, null, 2)}\n`,
    },
    {
      name: "styles.css",
      content: `.starter-wrap { max-width: 880px; margin: 0 auto; display: grid; gap: 16px; }
.starter-card { background: var(--card); border: 1px solid var(--border); border-radius: var(--r-lg); padding: 16px; }
.starter-card h2 { margin: 0 0 8px; font-size: var(--text-md); }
.starter-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.starter-row { display: flex; justify-content: space-between; align-items: center; padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--r-md); }
.starter-muted { color: var(--muted); font-size: var(--text-sm); }
`,
    },
    {
      name: "index.js",
      content: `const { h, mount } = window.oe.ui;
const root = document.getElementById("oe-root");
const PLUGIN_NAME = ${JSON.stringify(manifest.name)};

async function load() {
  const ctx = await window.oe.ready;
  const grants = (ctx.capabilities && Array.isArray(ctx.capabilities.actions))
    ? ctx.capabilities.actions
    : [];
  mount(
    root,
    h(
      "div",
      { className: "starter-wrap" },
      h(
        "div",
        { className: "starter-card" },
        h("h2", null, PLUGIN_NAME),
        h(
          "p",
          { className: "starter-muted" },
          "Mode: " + ctx.previewMode + " · SDK v" + ctx.sdkVersion + " · Capabilities: " + grants.length,
        ),
        h(
          "p",
          { className: "starter-muted" },
          "Add scoped actions (for example workspace.customModule.record.list or projects.task.list) to plugin.json capabilities and call window.oe.action(...) to connect live workspace data.",
        ),
      ),
    ),
  );
}

window.oe.onRefresh(() => void load());
void load();
`,
    },
    {
      name: "README.md",
      content: `# ${manifest.name}

OwnEverything Runtime UI Plugin (\`/ui/${slug}\`).

## Local development

\`\`\`sh
pnpm ui-plugin validate .
pnpm ui-plugin dev .
\`\`\`

## Publish a draft revision to a workspace

\`\`\`sh
OWNEVERYTHING_TOKEN=oe_user_... pnpm ui-plugin push . --url https://your-workspace.example.com
\`\`\`
`,
    },
  ];

  const written: string[] = [];
  for (const file of files) {
    const target = path.join(absDir, file.name);
    if (existsSync(target) && !options.force) {
      throw new Error(`File already exists: ${target} (pass --force to overwrite)`);
    }
    writeFileSync(target, file.content, "utf8");
    written.push(target);
  }
  return { dir: absDir, files: written };
}

export interface PushUiPluginOptions {
  readonly url: string;
  readonly token: string;
  readonly summary?: string;
  readonly allowInsecureHttp?: boolean;
  readonly fetchFn?: typeof fetch;
}

export type PushUiPluginResult =
  | {
      readonly action: "created" | "revision_created";
      readonly pluginId: string;
      readonly slug: string;
      readonly revisionId: string;
      readonly revisionNumber: number;
      readonly contentSha256: string;
      readonly reviewUrl: string;
    }
  | {
      readonly action: "pending_approval";
      readonly approvalId: string;
      readonly slug: string;
      readonly contentSha256: string;
      readonly reviewUrl: string;
    };

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

async function callRemoteAction(
  baseUrl: string,
  token: string,
  action: string,
  input: unknown,
  idempotencyKey?: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/api/actions`;
  const response = await fetchFn(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      action,
      input,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    }),
  });
  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    parsed = { error: text || `HTTP ${response.status}` };
  }
  return { status: response.status, body: parsed };
}

/**
 * Bundles and pushes a local UI plugin folder as a new immutable draft revision
 * on a local, self-hosted, or cloud OwnEverything workspace (ADR 0107).
 */
export async function pushUiPluginFolder(
  dir: string,
  options: PushUiPluginOptions,
): Promise<PushUiPluginResult> {
  const loaded = loadUiPluginFolder(dir);
  const baseUrl = options.url.trim().replace(/\/+$/, "");
  const token = options.token.trim();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    throw new Error("Workspace --url must be a valid http:// or https:// URL");
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new Error("Workspace --url must start with http:// or https://");
  }
  if (
    parsedUrl.protocol === "http:" &&
    !isLoopbackHost(parsedUrl.hostname) &&
    !options.allowInsecureHttp
  ) {
    throw new Error(
      "Refusing to transmit Personal AI token over plain HTTP to a non-loopback host; use https:// or pass --allow-insecure-http",
    );
  }
  if (!token) {
    throw new Error(
      "Personal AI token is required (set OWNEVERYTHING_TOKEN or pipe via --token-stdin)",
    );
  }
  const fetchFn = options.fetchFn ?? fetch;

  const lookup = await callRemoteAction(
    baseUrl,
    token,
    "workspace.uiPlugin.get",
    { slug: loaded.manifest.slug, includeSource: false },
    undefined,
    fetchFn,
  );

  const summary =
    options.summary?.trim() ||
    loaded.manifest.summary.trim() ||
    `Pushed from local folder (${loaded.contentSha256.slice(0, 8)})`;

  let created: "created" | "revision_created";
  let res: { status: number; body: Record<string, unknown> };

  if (lookup.status === 404) {
    created = "created";
    res = await callRemoteAction(
      baseUrl,
      token,
      "workspace.uiPlugin.create",
      {
        slug: loaded.manifest.slug,
        name: loaded.manifest.name,
        description: loaded.manifest.description,
        icon: loaded.manifest.icon,
        sdkVersion: loaded.manifest.sdkVersion,
        summary,
        capabilities: loaded.manifest.capabilities,
        cssBody: loaded.cssBody,
        jsBody: loaded.jsBody,
      },
      `ui-plugin-create:${loaded.manifest.slug}:${loaded.contentSha256.slice(0, 16)}:${randomUUID().slice(0, 8)}`,
      fetchFn,
    );
  } else if (lookup.status >= 200 && lookup.status < 300) {
    created = "revision_created";
    res = await callRemoteAction(
      baseUrl,
      token,
      "workspace.uiPlugin.revision.create",
      {
        slug: loaded.manifest.slug,
        name: loaded.manifest.name,
        description: loaded.manifest.description,
        icon: loaded.manifest.icon,
        sdkVersion: loaded.manifest.sdkVersion,
        summary,
        capabilities: loaded.manifest.capabilities,
        cssBody: loaded.cssBody,
        jsBody: loaded.jsBody,
      },
      `ui-plugin-rev:${loaded.manifest.slug}:${loaded.contentSha256.slice(0, 16)}:${randomUUID().slice(0, 8)}`,
      fetchFn,
    );
  } else {
    throw new Error(
      `Failed to inspect workspace (${lookup.status}): ${String(lookup.body["error"] ?? "Unknown error")}`,
    );
  }

  if (res.status < 200 || res.status >= 300) {
    throw new Error(
      `Push failed (${res.status}): ${String(res.body["error"] ?? "Unknown error")}`,
    );
  }

  const rawResult = res.body["result"];
  const pendingApproval = PendingApprovalOutcome.safeParse(rawResult);
  if (pendingApproval.success) {
    return {
      action: "pending_approval",
      approvalId: pendingApproval.data.approvalId,
      slug: loaded.manifest.slug,
      contentSha256: loaded.contentSha256,
      reviewUrl: `${baseUrl}/approvals`,
    };
  }

  const pluginView = rawResult as {
    id?: string;
    slug?: string;
    latestDraftRevision?: {
      id: string;
      revisionNumber: number;
      contentSha256: string;
    } | null;
  };
  if (typeof pluginView?.id !== "string" || typeof pluginView?.slug !== "string") {
    throw new Error("Unexpected response from workspace while pushing UI plugin draft");
  }
  const draft = pluginView.latestDraftRevision;
  return {
    action: created,
    pluginId: pluginView.id,
    slug: pluginView.slug,
    revisionId: draft?.id ?? "",
    revisionNumber: draft?.revisionNumber ?? 1,
    contentSha256: draft?.contentSha256 ?? loaded.contentSha256,
    reviewUrl: `${baseUrl}/ui/${encodeURIComponent(pluginView.slug)}`,
  };
}

function buildLocalDevContext(loaded: LoadedUiPluginFolder) {
  return {
    pluginId: "local-dev",
    slug: loaded.manifest.slug,
    name: loaded.manifest.name,
    byteSize: loaded.byteSize,
    revisionId: loaded.contentSha256.slice(0, 12),
    sdkVersion: loaded.manifest.sdkVersion,
    previewMode: "synthetic" as const,
    viewerRole: "owner" as const,
    capabilities: loaded.manifest.capabilities,
  };
}

function buildLocalDevShellHtml(origin: string, loaded: LoadedUiPluginFolder): string {
  const safeName = loaded.manifest.name
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  const initPayload = JSON.stringify(buildLocalDevContext(loaded));

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${safeName} · Local UI Plugin Dev</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; height: 100vh; display: flex; flex-direction: column; background: #f8f8f9; color: #1b1c20; }
    header { display: flex; align-items: center; justify-content: space-between; padding: 10px 16px; border-bottom: 1px solid #e9e9ec; background: #fff; font-size: 13px; }
    .meta { color: #62646e; font-family: ui-monospace, monospace; font-size: 12px; }
    .controls { display: flex; gap: 8px; align-items: center; }
    button { border: 1px solid #d9d9de; background: #fff; border-radius: 6px; padding: 4px 10px; cursor: pointer; font-size: 12px; }
    iframe { flex: 1; width: 100%; border: 0; background: #fff; }
  </style>
</head>
<body>
  <header>
    <div><strong id="plugin-title">${safeName}</strong> <span id="plugin-meta" class="meta">(/ui/${loaded.manifest.slug} · local synthetic sandbox · ${(loaded.byteSize / 1024).toFixed(1)} KiB)</span></div>
    <div class="controls">
      <button id="theme-btn" type="button">Toggle dark</button>
      <button id="reload-btn" type="button">Reload</button>
    </div>
  </header>
  <iframe id="frame" sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer" src="${origin}/api/ui-plugins/local/frame?t=${Date.now()}" title="${safeName}"></iframe>
  <script>
    const frame = document.getElementById("frame");
    const themeBtn = document.getElementById("theme-btn");
    const reloadBtn = document.getElementById("reload-btn");
    const titleEl = document.getElementById("plugin-title");
    const metaEl = document.getElementById("plugin-meta");
    let baseContext = ${initPayload};
    let theme = "light";
    let port = null;
    let loadedCount = 0;

    async function mountFrame() {
      try {
        const ctxRes = await fetch("/api/ui-plugins/local/context");
        if (ctxRes.ok) {
          baseContext = await ctxRes.json();
          titleEl.textContent = baseContext.name;
          metaEl.textContent = "(/ui/" + baseContext.slug + " · local synthetic sandbox · " + (baseContext.byteSize / 1024).toFixed(1) + " KiB)";
        }
      } catch (_) {}
      loadedCount = 0;
      if (port) { port.close(); port = null; }
      frame.src = "${origin}/api/ui-plugins/local/frame?t=" + Date.now();
    }

    frame.addEventListener("load", () => {
      loadedCount += 1;
      if (loadedCount > 1) {
        if (port) { port.close(); port = null; }
        return;
      }
      const ch = new MessageChannel();
      port = ch.port1;
      port.onmessage = async (event) => {
        const msg = event.data;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "oe:action") {
          try {
            const res = await fetch("/api/ui-plugins/local/actions", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: msg.action, input: msg.input }),
            });
            const body = await res.json();
            port.postMessage(res.ok ? { type: "oe:action:result", id: msg.id, ok: true, result: body.result } : { type: "oe:action:result", id: msg.id, ok: false, error: { status: res.status, message: body.error || "Failed" } });
          } catch (err) {
            port.postMessage({ type: "oe:action:result", id: msg.id, ok: false, error: { status: 500, message: String(err) } });
          }
        }
      };
      port.start();
      frame.contentWindow.postMessage({ type: "oe:init", theme, context: Object.assign({}, baseContext, { theme }) }, "*", [ch.port2]);
    });

    themeBtn.addEventListener("click", () => {
      theme = theme === "light" ? "dark" : "light";
      themeBtn.textContent = theme === "light" ? "Toggle dark" : "Toggle light";
      if (port) port.postMessage({ type: "oe:theme", theme });
    });
    reloadBtn.addEventListener("click", () => void mountFrame());

    const es = new EventSource("/api/ui-plugins/local/watch");
    es.addEventListener("reload", () => void mountFrame());
  </script>
</body>
</html>`;
}

export interface LocalUiPluginDevHandle {
  readonly url: string;
  readonly close: () => Promise<void>;
}

/**
 * Starts a loopback hot-reloading dev harness mirroring the exact production
 * sandbox CSP, `frame-src`, `MessageChannel`, and synthetic fixtures (ADR 0107).
 */
export async function startUiPluginDevServer(
  dir: string,
  options?: { port?: number; host?: string },
): Promise<LocalUiPluginDevHandle> {
  const absDir = path.resolve(dir);
  let loaded = loadUiPluginFolder(absDir);
  let session = createSyntheticUiPluginSession(loaded.manifest.capabilities);
  let lastCapsKey = JSON.stringify(loaded.manifest.capabilities);

  const clients = new Set<import("node:http").ServerResponse>();
  const watcher = watch(absDir, { persistent: false }, () => {
    try {
      loaded = loadUiPluginFolder(absDir);
      const capsKey = JSON.stringify(loaded.manifest.capabilities);
      if (capsKey !== lastCapsKey) {
        session = createSyntheticUiPluginSession(loaded.manifest.capabilities);
        lastCapsKey = capsKey;
      }
      for (const res of clients) {
        res.write("event: reload\ndata: {}\n\n");
      }
    } catch {
      // Keep running while the user finishes editing; next save reloads cleanly.
    }
  });

  const host = options?.host ?? "127.0.0.1";
  const requestedPort = options?.port ?? 4310;

  const server: Server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", `http://${host}`);
    const address = server.address();
    const boundPort =
      address && typeof address === "object" ? address.port : requestedPort;
    const origin = `http://${host}:${boundPort}`;

    if (reqUrl.pathname === "/") {
      try {
        loaded = loadUiPluginFolder(absDir);
      } catch (err) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(err instanceof Error ? err.message : String(err));
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `frame-src ${origin}/api/ui-plugins/`,
        "Cache-Control": "no-store",
      });
      res.end(buildLocalDevShellHtml(origin, loaded));
      return;
    }

    if (reqUrl.pathname === "/api/ui-plugins/local/context") {
      try {
        loaded = loadUiPluginFolder(absDir);
        const capsKey = JSON.stringify(loaded.manifest.capabilities);
        if (capsKey !== lastCapsKey) {
          session = createSyntheticUiPluginSession(loaded.manifest.capabilities);
          lastCapsKey = capsKey;
        }
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify(buildLocalDevContext(loaded)));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    if (reqUrl.pathname === "/api/ui-plugins/local/frame") {
      try {
        loaded = loadUiPluginFolder(absDir);
        const html = buildUiPluginFrameHtml({
          title: loaded.manifest.name,
          cssBody: loaded.cssBody,
          jsBody: loaded.jsBody,
          sdkVersion: loaded.manifest.sdkVersion,
        });
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": UI_PLUGIN_FRAME_CSP,
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "Cache-Control": "no-store",
        });
        res.end(html);
      } catch (err) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (reqUrl.pathname === "/api/ui-plugins/local/actions" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          action?: string;
          input?: unknown;
        };
        const result = await session.execute(String(body.action ?? ""), body.input);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ result }));
      } catch (err) {
        const status =
          typeof (err as { status?: unknown })?.status === "number"
            ? (err as { status: number }).status
            : 500;
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            error: err instanceof Error ? err.message : "Action failed",
          }),
        );
      }
      return;
    }

    if (reqUrl.pathname === "/api/ui-plugins/local/watch") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      });
      res.write(": connected\n\n");
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => resolve());
  });
  const address = server.address();
  const actualPort =
    address && typeof address === "object" ? address.port : requestedPort;

  return {
    url: `http://${host}:${actualPort}`,
    close: async () => {
      watcher.close();
      for (const client of clients) client.end();
      clients.clear();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function readFlag(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function readStdinToken(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data.trim()));
    process.stdin.on("error", reject);
  });
}

export async function runUiPluginCli(
  argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
  const [command, ...afterCommand] = argv;
  const hasPositionalDir =
    afterCommand.length > 0 && !afterCommand[0]!.startsWith("-");
  const rawTargetDir = hasPositionalDir ? afterCommand[0]! : ".";
  const rest = hasPositionalDir ? afterCommand.slice(1) : afterCommand;
  const invokeCwd = process.env["INIT_CWD"] || process.cwd();
  const targetDir = path.isAbsolute(rawTargetDir)
    ? rawTargetDir
    : path.resolve(invokeCwd, rawTargetDir);
  if (!command || command === "-h" || command === "--help") {
    console.log(
      [
        "Usage: pnpm ui-plugin <command> [dir] [options]",
        "",
        "Commands:",
        "  init <dir> --slug <slug> --name <name> [--force]     Scaffold a local UI plugin folder",
        "  validate <dir>                                        Validate plugin.json, source bounds & safety",
        "  dev <dir> [--port 4310]                               Start local sandbox preview server with live reload",
        "  push <dir> --url <workspaceUrl> [--summary <text>]    Publish a draft revision (uses OWNEVERYTHING_TOKEN or --token-stdin)",
      ].join("\n"),
    );
    return;
  }

  if (command === "init") {
    const slug = readFlag(rest, "--slug") ?? path.basename(path.resolve(targetDir)).toLowerCase().replace(/[^a-z0-9-]+/g, "-");
    const name = readFlag(rest, "--name") ?? slug;
    const description = readFlag(rest, "--description");
    const force = rest.includes("--force");
    const created = initUiPluginFolder(targetDir, {
      slug,
      name,
      ...(description ? { description } : {}),
      force,
    });
    console.log(`Created UI plugin scaffold in ${created.dir}:`);
    for (const file of created.files) console.log(`  - ${file}`);
    return;
  }

  if (command === "validate") {
    const loaded = loadUiPluginFolder(targetDir);
    console.log(
      JSON.stringify(
        {
          ok: true,
          slug: loaded.manifest.slug,
          name: loaded.manifest.name,
          sdkVersion: loaded.manifest.sdkVersion,
          capabilities: loaded.manifest.capabilities.actions.length,
          byteSize: loaded.byteSize,
          contentSha256: loaded.contentSha256,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "dev") {
    const portRaw = readFlag(rest, "--port");
    const port = portRaw ? Number.parseInt(portRaw, 10) : 4310;
    const handle = await startUiPluginDevServer(targetDir, {
      port: Number.isFinite(port) ? port : 4310,
    });
    console.log(`Local UI plugin sandbox running at ${handle.url}`);
    console.log("Editing files in the plugin folder reloads automatically. Press Ctrl+C to stop.");
    await new Promise<void>((resolve) => {
      process.once("SIGINT", () => void handle.close().then(resolve));
      process.once("SIGTERM", () => void handle.close().then(resolve));
    });
    return;
  }

  if (command === "push") {
    const url =
      readFlag(rest, "--url") ?? process.env["OWNEVERYTHING_URL"] ?? "";
    const summary = readFlag(rest, "--summary");
    const allowInsecureHttp = rest.includes("--allow-insecure-http");
    const token = rest.includes("--token-stdin")
      ? await readStdinToken()
      : (process.env["OWNEVERYTHING_TOKEN"] ?? "");
    const result = await pushUiPluginFolder(targetDir, {
      url,
      token,
      allowInsecureHttp,
      ...(summary ? { summary } : {}),
    });
    console.log(
      JSON.stringify(
        {
          ok: true,
          ...result,
          nextStep:
            result.action === "pending_approval"
              ? `Approval ${result.approvalId} is queued at ${result.reviewUrl}.`
              : `Open ${result.reviewUrl} as a workspace owner to review capabilities, preview with synthetic data, and click Approve & Publish.`,
        },
        null,
        2,
      ),
    );
    return;
  }

  throw new Error(`Unknown ui-plugin subcommand: ${command}`);
}

export type { UiPluginCapabilities };
