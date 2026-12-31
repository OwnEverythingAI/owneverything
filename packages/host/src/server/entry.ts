import {
  createServerEntry as createStartServerEntry,
  createStartHandler,
  defaultStreamHandler,
} from "@tanstack/react-start/server";
import { configureServerHost, type ServerHost } from "./host.ts";
import { handleUiPluginNotFound } from "./ui-plugins.ts";
import { getWorkspace } from "./workspace.ts";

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

  const directives: string[] = existing.trim() ? [existing.trim().replace(/;+$/, "")] : [];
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
 * The default export of the customer's `src/server.ts`. It records the server
 * composition before TanStack Start handles any request.
 */
export function createServerEntry(host: ServerHost) {
  configureServerHost(host);
  const handler = createStartHandler(defaultStreamHandler);
  return createStartServerEntry({
    fetch: async (request) => {
      const response = await handler(request);
      let configuredBaseUrl: string | undefined;
      try {
        configuredBaseUrl = getWorkspace()?.config.baseURL;
      } catch {
        configuredBaseUrl = undefined;
      }
      return applyHostFrameSrcCsp(request, response, { configuredBaseUrl });
    },
  });
}
