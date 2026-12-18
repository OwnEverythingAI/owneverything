import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import http from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  computePkceCodeChallenge,
  exchangeOAuthCode,
  fetchDesktopEnabledApps,
  normalizeOAuthBaseUrl,
  prepareOAuthPairing,
} from "./oauth-client.ts";

async function startTestServer(
  handler: http.RequestListener,
): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const sockets = new Set<Socket>();
  const server = http.createServer(handler);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("normalizeOAuthBaseUrl", () => {
  it("accepts https and loopback http origins and rejects insecure or credentialed URLs", () => {
    assert.equal(
      normalizeOAuthBaseUrl("https://workspace.example.com/some/path?x=1"),
      "https://workspace.example.com",
    );
    assert.equal(
      normalizeOAuthBaseUrl("http://127.0.0.1:3000/login"),
      "http://127.0.0.1:3000",
    );
    assert.equal(
      normalizeOAuthBaseUrl("http://localhost:3000/"),
      "http://localhost:3000",
    );
    assert.equal(
      normalizeOAuthBaseUrl("http://[::1]:3000/"),
      "http://[::1]:3000",
    );

    assert.throws(
      () => normalizeOAuthBaseUrl("http://workspace.example.com"),
      /https:\/\//,
    );
    assert.throws(
      () => normalizeOAuthBaseUrl("https://user:pass@workspace.example.com"),
      /embedded credentials/,
    );
    assert.throws(
      () => normalizeOAuthBaseUrl("file:///etc/passwd"),
      /https:\/\//,
    );
  });
});

describe("prepareOAuthPairing", () => {
  it("computes S256 codeChallenge, registers client, and discovers consoleOrigin, suggestedName, and oidcOrigin (302 Location)", async () => {
    const captured: {
      registerBody: Record<string, unknown> | null;
      registerContentType: string | undefined;
      ssoProbeHeaders: http.IncomingHttpHeaders | null;
      ssoProbeBody: Record<string, unknown> | null;
    } = {
      registerBody: null,
      registerContentType: undefined,
      ssoProbeHeaders: null,
      ssoProbeBody: null,
    };

    const srv = await startTestServer(async (req, res) => {
      if (req.url === "/api/mcp/oauth/register" && req.method === "POST") {
        captured.registerContentType = req.headers["content-type"];
        captured.registerBody = JSON.parse(await readRequestBody(req)) as Record<
          string,
          unknown
        >;
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            client_id: "client_abc123",
            client_name: "OwnEverything Desktop",
            redirect_uris: captured.registerBody["redirect_uris"],
            token_endpoint_auth_method: "none",
          }),
        );
        return;
      }

      if (req.url === "/login" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html>
  <head><title>Acme Ops · Sign in</title></head>
  <body>
    <a class="button-link primary" href="https://console.example.com/open?workspace=acme.example.com">Continue with console.example.com</a>
    <button>Continue with company SSO</button>
  </body>
</html>`);
        return;
      }

      if (req.url === "/api/auth/sign-in/social" && req.method === "POST") {
        captured.ssoProbeHeaders = req.headers;
        captured.ssoProbeBody = JSON.parse(await readRequestBody(req)) as Record<
          string,
          unknown
        >;
        res.writeHead(302, {
          Location: "https://idp.example.com/oauth2/authorize?client_id=xyz",
        });
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });

    try {
      const codeVerifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
      const expectedChallenge = createHash("sha256")
        .update(codeVerifier)
        .digest("base64url");
      const redirectUri = "http://127.0.0.1:49152/oauth/callback";

      assert.equal(computePkceCodeChallenge(codeVerifier), expectedChallenge);

      const result = await prepareOAuthPairing({
        baseUrl: srv.baseUrl,
        redirectUri,
        codeVerifier,
      });

      assert.equal(captured.registerContentType, "application/json");
      assert.deepEqual(captured.registerBody, {
        client_name: "OwnEverything Desktop",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      });

      assert.equal(captured.ssoProbeHeaders?.["origin"], srv.baseUrl);
      assert.deepEqual(captured.ssoProbeBody, {
        provider: "company",
        callbackURL: "/",
      });

      assert.deepEqual(result, {
        clientId: "client_abc123",
        clientName: "OwnEverything Desktop",
        codeChallenge: expectedChallenge,
        consoleOrigin: "https://console.example.com",
        oidcOrigin: "https://idp.example.com",
        suggestedName: "Acme Ops",
        supportsDesktopSession: false,
      });
    } finally {
      await srv.close();
    }
  });

  it("extracts consoleOrigin from SSR JSON, oidcOrigin from JSON { url }, and falls back to hostname on generic titles", async () => {
    const srv = await startTestServer(async (req, res) => {
      if (req.url === "/api/mcp/oauth/register" && req.method === "POST") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ client_id: "client_ssr_1" }));
        return;
      }
      if (req.url === "/login" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html>
  <head><title>Sign in · OwnEverything</title></head>
  <body>
    <script>window.__DATA__={"console":{"url":"https://console-ssr.example.com/path","signIn":false},"mode":"oidc"};</script>
  </body>
</html>`);
        return;
      }
      if (req.url === "/api/auth/sign-in/social" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            url: "https://login.sso-provider.example.net/authorize?state=1",
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const result = await prepareOAuthPairing({
        baseUrl: srv.baseUrl,
        redirectUri: "http://127.0.0.1:41000/oauth/callback",
        codeVerifier: "verifier_value_0123456789abcdef0123456789abcdef",
      });

      assert.equal(result.clientId, "client_ssr_1");
      assert.equal(result.clientName, "OwnEverything Desktop");
      assert.equal(result.consoleOrigin, "https://console-ssr.example.com");
      assert.equal(
        result.oidcOrigin,
        "https://login.sso-provider.example.net",
      );
      assert.equal(result.suggestedName, "127.0.0.1");
    } finally {
      await srv.close();
    }
  });

  it("extracts consoleOrigin from HTML-entity-escaped SSR console JSON (&quot;)", async () => {
    const srv = await startTestServer((req, res) => {
      if (req.url === "/api/mcp/oauth/register" && req.method === "POST") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ client_id: "client_entity_1" }));
        return;
      }
      if (req.url === "/login" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html><head><title>Sign in</title></head><body><div data-state="{&quot;console&quot;:{&quot;url&quot;:&quot;https://entity-console.example.com&quot;}}"></div></body></html>`,
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const result = await prepareOAuthPairing({
        baseUrl: srv.baseUrl,
        redirectUri: "http://127.0.0.1:41000/oauth/callback",
        codeVerifier: "verifier_value_0123456789abcdef0123456789abcdef",
      });
      assert.equal(result.consoleOrigin, "https://entity-console.example.com");
    } finally {
      await srv.close();
    }
  });

  it("rejects 3xx redirects on /api/mcp/oauth/register", async () => {
    const srv = await startTestServer((req, res) => {
      if (req.url === "/api/mcp/oauth/register") {
        res.writeHead(302, { Location: "https://evil.example.com/register" });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      await assert.rejects(
        () =>
          prepareOAuthPairing({
            baseUrl: srv.baseUrl,
            redirectUri: "http://127.0.0.1:41000/oauth/callback",
            codeVerifier: "verifier_value_0123456789abcdef0123456789abcdef",
          }),
        /Refusing HTTP 302 redirect/,
      );
    } finally {
      await srv.close();
    }
  });

  it("never fails pairing when /login discovery fails and defaults consoleOrigin for non-loopback HTTPS workspaces", async () => {
    const srv = await startTestServer((req, res) => {
      if (req.url === "/api/mcp/oauth/register" && req.method === "POST") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ client_id: "client_fallback_1" }));
        return;
      }
      if (req.url === "/login") {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("Internal Server Error");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      // Loopback HTTP fallback: consoleOrigin is null when /login fails
      const loopbackResult = await prepareOAuthPairing({
        baseUrl: srv.baseUrl,
        redirectUri: "http://127.0.0.1:42000/oauth/callback",
        codeVerifier: "verifier_value_0123456789abcdef0123456789abcdef",
      });
      assert.equal(loopbackResult.clientId, "client_fallback_1");
      assert.equal(loopbackResult.consoleOrigin, null);
      assert.equal(loopbackResult.oidcOrigin, null);
      assert.equal(loopbackResult.suggestedName, "127.0.0.1");

      // Non-loopback HTTPS fallback: consoleOrigin defaults to https://cloud.owneverything.ai
      const remoteOrigin = "https://workspace.example.org";
      const httpsResult = await prepareOAuthPairing({
        baseUrl: remoteOrigin,
        redirectUri: "http://127.0.0.1:42000/oauth/callback",
        codeVerifier: "verifier_value_0123456789abcdef0123456789abcdef",
        fetchFn: (input, init) => {
          const targetUrl = new URL(String(input));
          const mappedUrl = `${srv.baseUrl}${targetUrl.pathname}${targetUrl.search}`;
          return globalThis.fetch(mappedUrl, init);
        },
      });
      assert.equal(httpsResult.clientId, "client_fallback_1");
      assert.equal(httpsResult.consoleOrigin, "https://cloud.owneverything.ai");
      assert.equal(httpsResult.oidcOrigin, null);
      assert.equal(httpsResult.suggestedName, "workspace.example.org");
    } finally {
      await srv.close();
    }
  });

  it("rejects registration responses without a valid client_id", async () => {
    const srv = await startTestServer((req, res) => {
      if (req.url === "/api/mcp/oauth/register") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ client_name: "OwnEverything Desktop" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      await assert.rejects(
        () =>
          prepareOAuthPairing({
            baseUrl: srv.baseUrl,
            redirectUri: "http://127.0.0.1:42000/oauth/callback",
            codeVerifier: "verifier_value_0123456789abcdef0123456789abcdef",
          }),
        /client_id/,
      );
    } finally {
      await srv.close();
    }
  });
});

describe("exchangeOAuthCode", () => {
  it("posts form-urlencoded parameters and returns oe_user_ accessToken, tokenType, and scope", async () => {
    const captured: {
      contentType: string | undefined;
      form: URLSearchParams | null;
    } = {
      contentType: undefined,
      form: null,
    };

    const srv = await startTestServer(async (req, res) => {
      if (req.url === "/api/mcp/oauth/token" && req.method === "POST") {
        captured.contentType = req.headers["content-type"];
        captured.form = new URLSearchParams(await readRequestBody(req));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "oe_user_secret_token_999",
            token_type: "Bearer",
            scope: "mcp",
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const result = await exchangeOAuthCode({
        baseUrl: srv.baseUrl,
        clientId: "client_123",
        code: "auth_code_xyz",
        redirectUri: "http://127.0.0.1:43000/oauth/callback",
        codeVerifier: "verifier_value_0123456789abcdef0123456789abcdef",
      });

      assert.equal(captured.contentType, "application/x-www-form-urlencoded");
      assert.equal(captured.form?.get("grant_type"), "authorization_code");
      assert.equal(captured.form?.get("code"), "auth_code_xyz");
      assert.equal(captured.form?.get("client_id"), "client_123");
      assert.equal(
        captured.form?.get("redirect_uri"),
        "http://127.0.0.1:43000/oauth/callback",
      );
      assert.equal(
        captured.form?.get("code_verifier"),
        "verifier_value_0123456789abcdef0123456789abcdef",
      );

      assert.deepEqual(result, {
        accessToken: "oe_user_secret_token_999",
        tokenType: "Bearer",
        scope: "mcp",
      });
    } finally {
      await srv.close();
    }
  });

  it("rejects 3xx redirects on /api/mcp/oauth/token", async () => {
    const srv = await startTestServer((req, res) => {
      if (req.url === "/api/mcp/oauth/token") {
        res.writeHead(307, { Location: "https://evil.example.com/token" });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      await assert.rejects(
        () =>
          exchangeOAuthCode({
            baseUrl: srv.baseUrl,
            clientId: "client_123",
            code: "auth_code_xyz",
            redirectUri: "http://127.0.0.1:43000/oauth/callback",
            codeVerifier: "verifier_value_0123456789abcdef0123456789abcdef",
          }),
        /Refusing HTTP 307 redirect/,
      );
    } finally {
      await srv.close();
    }
  });

  it("rejects non-oe_user_ access tokens", async () => {
    const srv = await startTestServer((req, res) => {
      if (req.url === "/api/mcp/oauth/token" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "unexpected_token_prefix",
            token_type: "Bearer",
            scope: "mcp",
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      await assert.rejects(
        () =>
          exchangeOAuthCode({
            baseUrl: srv.baseUrl,
            clientId: "client_123",
            code: "auth_code_xyz",
            redirectUri: "http://127.0.0.1:43000/oauth/callback",
            codeVerifier: "verifier_value_0123456789abcdef0123456789abcdef",
          }),
        /oe_user_/,
      );
    } finally {
      await srv.close();
    }
  });

  it("propagates HTTP error descriptions without leaking code or codeVerifier", async () => {
    const srv = await startTestServer((req, res) => {
      if (req.url === "/api/mcp/oauth/token" && req.method === "POST") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: "invalid_grant",
            error_description: "PKCE verification failed",
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const secretCode = "secret_auth_code_do_not_leak";
    const secretVerifier = "secret_code_verifier_do_not_leak_0123456789abcdef";
    try {
      await assert.rejects(
        () =>
          exchangeOAuthCode({
            baseUrl: srv.baseUrl,
            clientId: "client_123",
            code: secretCode,
            redirectUri: "http://127.0.0.1:43000/oauth/callback",
            codeVerifier: secretVerifier,
          }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.message, "PKCE verification failed");
          assert.ok(!err.message.includes(secretCode));
          assert.ok(!err.message.includes(secretVerifier));
          return true;
        },
      );
    } finally {
      await srv.close();
    }
  });
});

describe("Sidecar NDJSON RPC oauth_prepare_pairing & oauth_exchange_code", () => {
  it("handles oauth_prepare_pairing and oauth_exchange_code over stdin/stdout", async () => {
    const srv = await startTestServer(async (req, res) => {
      if (req.url === "/api/mcp/oauth/register" && req.method === "POST") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            client_id: "rpc_client_1",
            client_name: "OwnEverything Desktop",
          }),
        );
        return;
      }
      if (req.url === "/login" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<title>RPC Workspace · Sign in</title>");
        return;
      }
      if (req.url === "/api/mcp/oauth/token" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "oe_user_rpc_token_123",
            token_type: "Bearer",
            scope: "mcp",
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const indexPath = path.join(
      path.dirname(new URL(import.meta.url).pathname),
      "index.ts",
    );
    const child = spawn(process.execPath, [indexPath], {
      cwd: os.tmpdir(),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    try {
      await waitUntil(() => messages.some((m) => m["type"] === "ready"));

      const verifier = "rpc_verifier_0123456789abcdefghijklmnopqrstuvwxyz";
      const redirectUri = "http://127.0.0.1:45555/oauth/callback";
      child.stdin.write(
        `${JSON.stringify({
          id: "prep-1",
          method: "oauth_prepare_pairing",
          params: {
            baseUrl: srv.baseUrl,
            redirectUri,
            codeVerifier: verifier,
          },
        })}\n`,
      );
      await waitUntil(() =>
        messages.some((m) => m["type"] === "response" && m["id"] === "prep-1"),
      );
      const prepResp = messages.find((m) => m["id"] === "prep-1")!;
      assert.equal(prepResp["ok"], true);
      const prepResult = prepResp["result"] as Record<string, unknown>;
      assert.equal(prepResult["clientId"], "rpc_client_1");
      assert.equal(prepResult["suggestedName"], "RPC Workspace");
      assert.equal(
        prepResult["codeChallenge"],
        computePkceCodeChallenge(verifier),
      );

      child.stdin.write(
        `${JSON.stringify({
          id: "exch-1",
          method: "oauth_exchange_code",
          params: {
            baseUrl: srv.baseUrl,
            clientId: "rpc_client_1",
            code: "rpc_code_1",
            redirectUri,
            codeVerifier: verifier,
          },
        })}\n`,
      );
      await waitUntil(() =>
        messages.some((m) => m["type"] === "response" && m["id"] === "exch-1"),
      );
      const exchResp = messages.find((m) => m["id"] === "exch-1")!;
      assert.equal(exchResp["ok"], true);
      assert.deepEqual(exchResp["result"], {
        accessToken: "oe_user_rpc_token_123",
        tokenType: "Bearer",
        scope: "mcp",
      });

      child.stdin.write(
        `${JSON.stringify({ id: "s1", method: "shutdown", params: {} })}\n`,
      );
      const exitCode = await new Promise<number | null>((resolve) =>
        child.on("close", resolve),
      );
      assert.equal(exitCode, 0);
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
      }
      await srv.close();
    }
  });
});

describe("exchangeOAuthCode desktop handoff challenge & fetchDesktopEnabledApps", () => {
  it("negotiates supportsDesktopSession from OAuth authorization server metadata (false on legacy servers)", async () => {
    let includeDesktopSessionScope = true;
    const srv = await startTestServer(async (req, res) => {
      if (req.url === "/api/mcp/oauth/register" && req.method === "POST") {
        await readRequestBody(req);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            client_id: "client_cap",
            client_name: "OwnEverything Desktop",
          }),
        );
        return;
      }
      if (req.url === "/.well-known/oauth-authorization-server" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: srv.baseUrl,
            scopes_supported: includeDesktopSessionScope
              ? ["mcp", "desktop_session"]
              : ["mcp"],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const modern = await prepareOAuthPairing({
        baseUrl: srv.baseUrl,
        redirectUri: "http://127.0.0.1:45555/oauth/callback",
        codeVerifier: "pkce_verifier_0123456789abcdefghijklmnopqrstuvwxyz",
      });
      assert.equal(modern.supportsDesktopSession, true);

      includeDesktopSessionScope = false;
      const legacy = await prepareOAuthPairing({
        baseUrl: srv.baseUrl,
        redirectUri: "http://127.0.0.1:45555/oauth/callback",
        codeVerifier: "pkce_verifier_0123456789abcdefghijklmnopqrstuvwxyz",
      });
      assert.equal(legacy.supportsDesktopSession, false);
    } finally {
      await srv.close();
    }
  });

  it("sends hashed desktop_handoff_challenge (never raw verifier), validates exchangeUrl origin/path, and fetches enabledApps + customModules", async () => {
    let mode: "ok" | "cross-origin" | "404" = "ok";
    const capturedForms: URLSearchParams[] = [];
    const srv = await startTestServer(async (req, res) => {
      if (req.url === "/api/mcp/oauth/token" && req.method === "POST") {
        capturedForms.push(new URLSearchParams(await readRequestBody(req)));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "oe_user_test_token",
            token_type: "Bearer",
            scope: "mcp desktop_session",
            desktop_handoff_token: "handoff_payload.sig",
            desktop_handoff_exchange_url:
              mode === "cross-origin"
                ? "https://evil.example/api/auth/desktop/handoff"
                : `${srv.baseUrl}/api/auth/desktop/handoff`,
          }),
        );
        return;
      }
      if (req.url === "/api/auth/desktop/apps" && req.method === "GET") {
        assert.equal(req.headers.authorization, "Bearer oe_user_test_token");
        if (mode === "404") {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            enabledApps: ["projects", "inbox", "studio", "INVALID!"],
            customModules: [
              { slug: "ideas", title: "Ideas" },
              { slug: "BAD SLUG", title: "Ignored" },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const webviewVerifier = "wv_secret_verifier_0123456789abcdefghijklmno";
      const okRes = await exchangeOAuthCode({
        baseUrl: srv.baseUrl,
        clientId: "client_1",
        code: "code_1",
        redirectUri: "http://127.0.0.1:45555/oauth/callback",
        codeVerifier: "pkce_verifier_0123456789abcdefghijklmnopqrstuvwxyz",
        webviewVerifier,
      });
      const firstForm = capturedForms[0];
      assert.ok(firstForm);
      assert.equal(
        firstForm.get("desktop_handoff_challenge"),
        computePkceCodeChallenge(webviewVerifier),
      );
      assert.notEqual(firstForm.get("desktop_handoff_challenge"), webviewVerifier);
      assert.equal(okRes.desktopHandoffToken, "handoff_payload.sig");
      assert.equal(
        okRes.desktopHandoffExchangeUrl,
        `${srv.baseUrl}/api/auth/desktop/handoff`,
      );

      // Cross-origin exchangeUrl is ignored safely without leaking token
      mode = "cross-origin";
      const crossOriginRes = await exchangeOAuthCode({
        baseUrl: srv.baseUrl,
        clientId: "client_1",
        code: "code_2",
        redirectUri: "http://127.0.0.1:45555/oauth/callback",
        codeVerifier: "pkce_verifier_0123456789abcdefghijklmnopqrstuvwxyz",
        webviewVerifier,
      });
      assert.equal(crossOriginRes.desktopHandoffToken, undefined);
      assert.equal(crossOriginRes.desktopHandoffExchangeUrl, undefined);

      mode = "ok";
      const appsRes = await fetchDesktopEnabledApps({
        baseUrl: srv.baseUrl,
        token: "oe_user_test_token",
      });
      assert.deepEqual(appsRes, {
        supported: true,
        enabledApps: ["projects", "inbox", "studio"],
        customModules: [{ slug: "ideas", title: "Ideas" }],
      });

      mode = "404";
      const appsUnsupported = await fetchDesktopEnabledApps({
        baseUrl: srv.baseUrl,
        token: "oe_user_test_token",
      });
      assert.deepEqual(appsUnsupported, {
        supported: false,
        enabledApps: null,
        customModules: [],
      });
    } finally {
      await srv.close();
    }
  });
});
