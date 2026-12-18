import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http, { type Server } from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ThreadStore } from "./store/thread-store.ts";
import { computeReceiptLookupHashes } from "./thread-host.ts";
import {
  WorkspaceActionError,
  WorkspaceClient,
  bootstrapLocalOwnerAccount,
  computeWorkspaceSetupCode,
} from "./workspace-client.ts";
import {
  WorkspaceConnectionRegistry,
  type WorkspaceRevocationEvent,
} from "./workspace-connection.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startTestServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    bodyText: string,
  ) => void | Promise<void>,
): Promise<{
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}> {
  const sockets = new Set<Socket>();
  const server: Server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
    }
    await handler(req, res, Buffer.concat(chunks).toString("utf8"));
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.once("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      for (const s of sockets) s.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("WorkspaceClient redirect safety and MCP transport", () => {
  it("refuses 3xx redirects on callAction, callMcp, and SSE without forwarding credentials", async () => {
    let evilTargetHits = 0;
    const evilServer = await startTestServer((_req, res) => {
      evilTargetHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const redirectServer = await startTestServer((_req, res) => {
      res.writeHead(307, { Location: `${evilServer.baseUrl}/steal` });
      res.end();
    });

    try {
      const client = new WorkspaceClient({
        workspaceId: "ws-redir",
        baseUrl: redirectServer.baseUrl,
        token: "oe_user_secret_123",
      });

      await assert.rejects(
        () => client.callAction("workspace.member.list", {}),
        (err: unknown) =>
          err instanceof WorkspaceActionError && err.status === 307,
      );
      await assert.rejects(
        () =>
          client.callMcp(
            { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
            { tools: "all", meta: true },
          ),
        (err: unknown) =>
          err instanceof WorkspaceActionError && err.status === 307,
      );
      assert.equal(evilTargetHits, 0);

      // SSE also refuses redirects without hitting evilServer
      const sseStates: Array<{ connected: boolean; error: string | null }> = [];
      client.startEventStream({
        onHint: () => {},
        onStateChange: (connected, error) => sseStates.push({ connected, error }),
      });
      await new Promise((r) => setTimeout(r, 80));
      client.stopEventStream();
      assert.ok(sseStates.some((s) => !s.connected && s.error?.includes("307")));
      assert.equal(evilTargetHits, 0);
    } finally {
      await redirectServer.close();
      await evilServer.close();
    }
  });

  it("callMcp sends ?tools=all&meta=1 and parses SSE and JSON responses", async () => {
    const seenUrls: string[] = [];
    const seenAuth: string[] = [];
    let mode: "json" | "sse" = "json";

    const server = await startTestServer((req, res) => {
      seenUrls.push(req.url ?? "");
      seenAuth.push(String(req.headers.authorization ?? ""));
      if (mode === "json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { tools: [{ name: "crm_deal_search" }] },
          }),
        );
      } else {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            result: { tools: [{ name: "actions_search" }] },
          })}\n\n`,
        );
      }
    });

    try {
      const client = new WorkspaceClient({
        workspaceId: "ws-mcp",
        baseUrl: server.baseUrl,
        token: "oe_user_tok",
      });

      const r1 = await client.callMcp<{ result: { tools: Array<{ name: string }> } }>(
        { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        { tools: "all", meta: true },
      );
      assert.equal(seenUrls[0], "/api/mcp?tools=all&meta=1");
      assert.equal(seenAuth[0], "Bearer oe_user_tok");
      assert.equal(r1.result.tools[0]!.name, "crm_deal_search");

      mode = "sse";
      const r2 = await client.callMcp<{ result: { tools: Array<{ name: string }> } }>(
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        { tools: "hybrid", meta: false },
      );
      assert.equal(seenUrls[1], "/api/mcp?tools=hybrid&meta=0");
      assert.equal(r2.result.tools[0]!.name, "actions_search");
    } finally {
      await server.close();
    }
  });
});

describe("WorkspaceConnectionRegistry", () => {
  it("auto-bootstraps unclaimed Local Mode DB, persists credentials via callback, and stores zero tokens in SQLite", async () => {
    const appDataDir = makeTempDir("oe-wc-local-");
    const dbPath = path.join(appDataDir, "threads.db");
    const store = await ThreadStore.open({ dbPath });

    const authSecret = "a".repeat(48);
    const expectedCode = computeWorkspaceSetupCode(authSecret, "local");
    let setupDone = false;
    const issuedSecret = "oe_user_local_bootstrapped_secret_1";
    const callLog: string[] = [];

    const server = await startTestServer((req, res, bodyText) => {
      callLog.push(`${req.method} ${req.url}`);
      if (req.method === "GET" && req.url === "/login") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          setupDone
            ? "<html><body><h1>Welcome back</h1></body></html>"
            : "<html><body><h1>Set up your workspace</h1></body></html>",
        );
        return;
      }
      if (req.method === "POST" && req.url === "/api/setup") {
        assert.ok(req.headers.origin?.startsWith("http://127.0.0.1:"));
        const body = JSON.parse(bodyText) as {
          code: string;
          email: string;
          password: string;
        };
        assert.equal(body.code, expectedCode);
        assert.ok(body.password.length >= 24);
        setupDone = true;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ complete: true }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/auth/sign-in/email") {
        assert.ok(req.headers.origin?.startsWith("http://127.0.0.1:"));
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": "better-auth.session_token=sess_local_1; Path=/; HttpOnly",
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        const body = JSON.parse(bodyText) as { action: string };
        if (body.action === "workspace.personalToken.issue") {
          assert.equal(req.headers.cookie, "better-auth.session_token=sess_local_1");
          assert.ok(req.headers.origin?.startsWith("http://127.0.0.1:"));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              result: {
                id: "tok-local-1",
                userId: "user-local-owner",
                name: "OwnEverything Desktop",
                secret: issuedSecret,
              },
            }),
          );
          return;
        }
        if (body.action === "workspace.member.list") {
          assert.equal(req.headers.authorization, `Bearer ${issuedSecret}`);
          assert.equal(req.headers.origin, undefined);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              result: [{ id: "user-local-owner", name: "Local Owner" }],
            }),
          );
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const registry = new WorkspaceConnectionRegistry({ store });
      let savedCreds: {
        installationId: string;
        personalToken: string;
        ownerEmail: string;
        ownerPassword: string;
      } | undefined;

      const conn = await registry.connectLocal({
        baseUrl: server.baseUrl,
        authSecret,
        installationId: "inst-local-1",
        onPersistCredentials: (creds) => {
          savedCreds = creds;
        },
      });

      assert.equal(conn.id, "local");
      assert.equal(conn.kind, "local");
      assert.equal(conn.status, "connected");
      assert.equal(conn.memberId, "user-local-owner");
      assert.equal(conn.tokenId, "tok-local-1");
      assert.equal(conn.generation, 1);
      if (!savedCreds) {
        assert.fail("Expected onPersistCredentials to be called");
      }
      assert.equal(savedCreds.personalToken, issuedSecret);
      assert.equal(savedCreds.ownerEmail, "local@owneverything.local");

      // Verify SQLite never stores raw tokens
      const rawDbText = fs.readFileSync(dbPath).toString("latin1");
      assert.equal(rawDbText.includes(issuedSecret), false);

      // Re-connecting with existing localPersonalToken skips /api/setup and verifies directly
      const callCountBefore = callLog.length;
      const conn2 = await registry.connectLocal({
        baseUrl: server.baseUrl,
        personalToken: issuedSecret,
        installationId: "inst-local-1",
        tokenId: "tok-local-1",
      });
      assert.equal(conn2.status, "connected");
      assert.equal(conn2.generation, 1);
      assert.equal(
        callLog.slice(callCountBefore).some((c) => c.includes("/api/setup")),
        false,
      );
    } finally {
      await server.close();
      await store.close();
    }
  });

  it("falls back to auth_required when Local Mode DB was claimed manually without a token", async () => {
    const appDataDir = makeTempDir("oe-wc-claimed-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });

    const server = await startTestServer((req, res) => {
      if (req.method === "GET" && req.url === "/login") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html><body><h1>Welcome back</h1></body></html>");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const registry = new WorkspaceConnectionRegistry({ store });
      const conn = await registry.connectLocal({
        baseUrl: server.baseUrl,
        authSecret: "b".repeat(48),
      });
      assert.equal(conn.status, "auth_required");
      assert.equal(registry.getClient("local"), null);
    } finally {
      await server.close();
      await store.close();
    }
  });

  it("Gate 3: emits revocation on principal swap & unpair while preserving thread_workspaces isolation", async () => {
    const appDataDir = makeTempDir("oe-wc-swap-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });

    const server = await startTestServer((req, res, bodyText) => {
      const auth = String(req.headers.authorization ?? "");
      if (req.method === "POST" && req.url === "/api/actions") {
        const body = JSON.parse(bodyText) as { action: string };
        if (body.action === "workspace.member.list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              result: [
                { id: "alice", name: "Alice" },
                { id: "bob", name: "Bob" },
              ],
            }),
          );
          return;
        }
        if (body.action === "workspace.member.whoami") {
          res.writeHead(200, { "Content-Type": "application/json" });
          if (auth === "Bearer oe_user_alice") {
            res.end(
              JSON.stringify({
                result: { memberId: "alice", memberRole: "owner", tokenId: "tok-a" },
              }),
            );
          } else if (auth === "Bearer oe_user_bob") {
            res.end(
              JSON.stringify({
                result: { memberId: "bob", memberRole: "editor", tokenId: "tok-b" },
              }),
            );
          } else {
            res.writeHead(401);
            res.end(JSON.stringify({ error: "Unauthorized" }));
          }
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const revocations: WorkspaceRevocationEvent[] = [];
      const registry = new WorkspaceConnectionRegistry({
        store,
        onRevoked: (ev) => revocations.push(ev),
      });

      const connA = await registry.connectPaired({
        id: "ws-cloud",
        name: "Northstar",
        baseUrl: server.baseUrl,
        token: "oe_user_alice",
        installationId: "org-1",
      });
      assert.equal(connA.memberId, "alice");
      assert.equal(connA.memberRole, "owner");
      assert.equal(connA.generation, 1);

      // Create a thread bound to Alice (generation 1)
      await store.createThread({
        id: "th-alice",
        title: "Alice Thread",
        workspaceConnectionId: "ws-cloud",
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
        environmentConfig: {},
        originKind: "user",
        originRef: null,
        connection: connA,
      });

      assert.equal(
        registry.isPrincipalActive({
          workspaceConnectionId: "ws-cloud",
          installationId: "org-1",
          memberId: "alice",
          connectionGeneration: 1,
        }),
        true,
      );

      // Swap token to Bob
      const connB = await registry.connectPaired({
        id: "ws-cloud",
        name: "Northstar",
        baseUrl: server.baseUrl,
        token: "oe_user_bob",
        installationId: "org-1",
      });
      assert.equal(connB.memberId, "bob");
      assert.equal(connB.memberRole, "editor");
      assert.equal(connB.generation, 2);

      assert.equal(revocations.length, 1);
      assert.equal(revocations[0]!.reason, "principal_swap");
      assert.equal(revocations[0]!.previousMemberId, "alice");
      assert.equal(revocations[0]!.previousGeneration, 1);
      assert.equal(revocations[0]!.newMemberId, "bob");
      assert.equal(revocations[0]!.newGeneration, 2);

      // Alice's historical thread binding is isolated from Bob's active principal
      assert.equal(
        registry.isPrincipalActive({
          workspaceConnectionId: "ws-cloud",
          installationId: "org-1",
          memberId: "alice",
          connectionGeneration: 1,
        }),
        false,
      );

      // Unpair via syncPairedWorkspaces([])
      await registry.syncPairedWorkspaces([]);
      assert.equal(revocations.length, 2);
      assert.equal(revocations[1]!.reason, "unpaired");
      assert.equal(registry.getConnection("ws-cloud")?.status, "revoked");
      assert.equal(registry.getClient("ws-cloud"), null);
    } finally {
      await server.close();
      await store.close();
    }
  });

  it("reconciles tool receipts via workspace.audit.list and degrades cleanly to unknown_outcome on 403/offline/missing", async () => {
    const appDataDir = makeTempDir("oe-wc-rec-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });

    const memberId = "user-owner-1";
    const tokenId = "tok-owner-1";
    const okHashes = computeReceiptLookupHashes(memberId, tokenId, "rk-ok");
    const failHashes = computeReceiptLookupHashes(memberId, tokenId, "rk-fail");

    let auditBehavior: "match_ok" | "match_fail" | "forbidden" | "empty" | "error" =
      "match_ok";

    const server = await startTestServer((req, res, bodyText) => {
      if (req.method === "POST" && req.url === "/api/actions") {
        const body = JSON.parse(bodyText) as {
          action: string;
          input?: { cursor?: string };
        };
        if (body.action === "workspace.member.list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              result: [{ id: memberId, name: "Owner", role: "owner" }],
            }),
          );
          return;
        }
        if (body.action === "workspace.audit.list") {
          if (auditBehavior === "forbidden") {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "audit:read required" }));
            return;
          }
          if (auditBehavior === "error") {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "internal error" }));
            return;
          }
          if (auditBehavior === "empty") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ result: { rows: [], next: null } }));
            return;
          }
          if (auditBehavior === "match_ok") {
            if (!body.input?.cursor) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  result: {
                    rows: [
                      {
                        kind: "action",
                        id: `r:${createHash("sha256").update("other").digest("hex")}`,
                        action: "crm.deal.update",
                        outcome: "ok",
                        retryKeyHash: "000000000000",
                        records: [],
                      },
                    ],
                    next: "2026-12-18T00:00:00.000Z|r:page2",
                  },
                }),
              );
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                result: {
                  rows: [
                    {
                      kind: "action",
                      id: okHashes.receiptId,
                      action: "crm.contact.create",
                      at: "2026-12-18T01:00:00.000Z",
                      outcome: "ok",
                      retryKeyHash: okHashes.retryKeyHash,
                      records: [{ module: "crm", type: "contact", id: "c-99" }],
                    },
                  ],
                  next: null,
                },
              }),
            );
            return;
          }
          if (auditBehavior === "match_fail") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                result: {
                  rows: [
                    {
                      kind: "action",
                      id: `f:${randomUUID()}`,
                      action: "crm.contact.create",
                      at: "2026-12-18T01:00:00.000Z",
                      outcome: "CONFLICT",
                      retryKeyHash: failHashes.retryKeyHash,
                      records: [],
                    },
                  ],
                  next: null,
                },
              }),
            );
            return;
          }
        }
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const registry = new WorkspaceConnectionRegistry({ store });
      await registry.connectPaired({
        id: "ws-audit",
        name: "Audit WS",
        baseUrl: server.baseUrl,
        token: "oe_user_audit",
        memberId,
        tokenId,
      });

      const okRes = await registry.reconcileToolReceipt("ws-audit", "rk-ok");
      assert.equal(okRes.status, "succeeded");
      assert.equal(okRes.receipt?.["auditEntryId"], okHashes.receiptId);

      auditBehavior = "match_fail";
      const failRes = await registry.reconcileToolReceipt("ws-audit", "rk-fail");
      assert.equal(failRes.status, "failed");
      assert.equal(failRes.receipt?.["outcome"], "CONFLICT");

      auditBehavior = "forbidden";
      const forbRes = await registry.reconcileToolReceipt("ws-audit", "rk-ok");
      assert.equal(forbRes.status, "unknown_outcome");

      auditBehavior = "empty";
      const missRes = await registry.reconcileToolReceipt("ws-audit", "rk-missing");
      assert.equal(missRes.status, "unknown_outcome");

      auditBehavior = "error";
      const errRes = await registry.reconcileToolReceipt("ws-audit", "rk-ok");
      assert.equal(errRes.status, "unknown_outcome");
    } finally {
      await server.close();
      await store.close();
    }
  });

  it("bootstrapLocalOwnerAccount supplies idempotencyKey and prefers workspace.member.whoami with safe multi-member fallback", async () => {
    const dir = makeTempDir("oe-wcr-whoami-");
    const store = await ThreadStore.open({ dbPath: path.join(dir, "threads.db") });

    const seenIdempotencyKeys: unknown[] = [];
    const authSecret = "local_secret_value_with_32_characters_ok";
    let mode: "whoami" | "fallback_multi" = "whoami";
    const actionLog: string[] = [];

    const server = await startTestServer(async (req, res, body) => {
      if (req.method === "GET" && req.url === "/api/setup") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ available: true }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/setup") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ organizationId: "org-local-1", userId: "usr-local-1" }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/auth/sign-in/email") {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": "better-auth.session_token=sess_tok_abc; Path=/; HttpOnly",
        });
        res.end(JSON.stringify({ user: { id: "usr-local-1" } }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        const parsed = JSON.parse(body) as {
          action: string;
          idempotencyKey?: unknown;
        };
        actionLog.push(parsed.action);
        if (parsed.action === "workspace.personalToken.issue") {
          seenIdempotencyKeys.push(parsed.idempotencyKey);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              result: {
                tokenId: "pat-boot-1",
                token: "oe_user_boot_token_1",
              },
            }),
          );
          return;
        }
        if (parsed.action === "workspace.member.whoami") {
          if (mode === "whoami") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                result: {
                  memberId: "mem-whoami-1",
                  role: "editor",
                  organizationId: "org-1",
                  tokenId: "tok-whoami-1",
                },
              }),
            );
            return;
          }
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ code: "UNKNOWN_ACTION", error: "Unknown action" }));
          return;
        }
        if (parsed.action === "workspace.member.list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              result: [
                { id: "mem-a", role: "owner" },
                { id: "mem-b", role: "editor" },
              ],
            }),
          );
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const boot = await bootstrapLocalOwnerAccount({
        baseUrl: server.baseUrl,
        authSecret,
        email: "owner@local.test",
        password: "local-password-123",
      });
      assert.equal(boot.personalToken, "oe_user_boot_token_1");
      assert.equal(typeof seenIdempotencyKeys[0], "string");
      assert.ok(String(seenIdempotencyKeys[0]).length >= 16);

      const registry = new WorkspaceConnectionRegistry({ store });
      actionLog.length = 0;
      const connWhoami = await registry.connectPaired({
        id: "ws-whoami",
        name: "Whoami WS",
        baseUrl: server.baseUrl,
        token: "oe_user_1",
        installationId: "inst-1",
      });
      assert.deepEqual(actionLog, ["workspace.member.whoami"]);
      assert.equal(connWhoami.memberId, "mem-whoami-1");
      assert.equal(connWhoami.memberRole, "editor");
      assert.equal(connWhoami.tokenId, "tok-whoami-1");

      // Expected memberId/generation checks in getClient
      assert.ok(
        registry.getClient("ws-whoami", {
          memberId: "mem-whoami-1",
          generation: connWhoami.generation,
        }),
      );
      assert.equal(
        registry.getClient("ws-whoami", {
          memberId: "wrong-member",
          generation: connWhoami.generation,
        }),
        null,
      );

      // Multi-member fallback when whoami returns 404/UNKNOWN_ACTION:
      // must set tokenId=null and NEVER guess "owner"
      mode = "fallback_multi";
      actionLog.length = 0;
      const connMulti = await registry.connectPaired({
        id: "ws-multi-fb",
        name: "Multi Fallback WS",
        baseUrl: server.baseUrl,
        token: "oe_user_2",
        installationId: "inst-2",
        tokenId: "hint-should-be-ignored",
      });
      assert.deepEqual(actionLog, [
        "workspace.member.whoami",
        "workspace.member.list",
      ]);
      assert.equal(connMulti.tokenId, null);
      assert.notEqual(connMulti.memberRole, "owner");
      assert.equal(connMulti.memberRole, "viewer");
    } finally {
      await server.close();
      await store.close();
    }
  });

  it("recovers an offline paired connection via refreshConnection so getToken becomes available on reconnect", async () => {
    const dir = makeTempDir("oe-conn-offline-recover-");
    const store = await ThreadStore.open({ dbPath: path.join(dir, "threads.db") });
    let online = false;
    const server = await startTestServer((req, res) => {
      if (!online) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "starting" }));
        return;
      }
      if (req.url === "/api/actions" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: {
              memberId: "mem-recover-1",
              role: "owner",
              organizationId: "org-recover-1",
              tokenId: "tok-recover-1",
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      const registry = new WorkspaceConnectionRegistry({ store });
      const initial = await registry.connectPaired({
        id: "ws-recover",
        name: "Recover WS",
        baseUrl: server.baseUrl,
        token: "oe_user_recover",
        installationId: "inst-recover",
      });
      assert.equal(initial.status, "offline");
      assert.equal(registry.getToken("ws-recover"), null);

      online = true;
      const refreshed = await registry.refreshConnection("ws-recover");
      assert.equal(refreshed?.status, "connected");
      assert.equal(registry.getToken("ws-recover"), "oe_user_recover");
    } finally {
      await server.close();
      await store.close();
    }
  });

  it("discards stale in-flight refreshConnection results across unpair, re-pair as B, and delayed 401 from A", async () => {
    const dir = makeTempDir("oe-conn-stale-refresh-");
    const store = await ThreadStore.open({ dbPath: path.join(dir, "threads.db") });

    let mode: "offline" | "defer_ok" | "defer_401" = "offline";
    const deferredRef: { release: (() => void) | null } = { release: null };
    const waitDeferred = () =>
      new Promise<void>((resolve) => {
        deferredRef.release = resolve;
      });
    let deferredStartedResolve: (() => void) | null = null;
    let deferredStarted = new Promise<void>((resolve) => {
      deferredStartedResolve = resolve;
    });

    const server = await startTestServer(async (req, res) => {
      if (req.url === "/api/actions" && req.method === "POST") {
        const auth = req.headers.authorization ?? "";
        if (auth === "Bearer oe_user_b") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              result: {
                memberId: "mem-b",
                role: "owner",
                organizationId: "org-1",
                tokenId: "tok-b",
              },
            }),
          );
          return;
        }
        if (mode === "offline") {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "offline" }));
          return;
        }
        if (mode === "defer_ok" || mode === "defer_401") {
          const outcome = mode;
          deferredStartedResolve?.();
          await waitDeferred();
          if (outcome === "defer_401") {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "revoked" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              result: {
                memberId: "mem-a",
                role: "owner",
                organizationId: "org-1",
                tokenId: "tok-a",
              },
            }),
          );
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const registry = new WorkspaceConnectionRegistry({ store });

      // Case 1: Delayed refresh of A finishes AFTER unpairWorkspace(A) -> stays revoked with null token
      await registry.connectPaired({
        id: "ws-race-1",
        name: "Race 1",
        baseUrl: server.baseUrl,
        token: "oe_user_a",
        installationId: "inst-1",
      });
      assert.equal(registry.getConnection("ws-race-1")?.status, "offline");

      mode = "defer_ok";
      const refreshUnpair = registry.refreshConnection("ws-race-1");
      await deferredStarted;
      await registry.unpairWorkspace("ws-race-1");
      assert.equal(registry.getConnection("ws-race-1")?.status, "revoked");
      assert.equal(registry.getToken("ws-race-1"), null);
      const genAfterUnpair = registry.getConnection("ws-race-1")?.generation;

      deferredRef.release?.();
      await refreshUnpair;
      assert.equal(registry.getConnection("ws-race-1")?.status, "revoked");
      assert.equal(registry.getConnection("ws-race-1")?.generation, genAfterUnpair);
      assert.equal(registry.getToken("ws-race-1"), null);

      // Case 2: Delayed refresh of A (200 OK) finishes AFTER re-pair as B -> stays B
      mode = "offline";
      await registry.connectPaired({
        id: "ws-race-2",
        name: "Race 2",
        baseUrl: server.baseUrl,
        token: "oe_user_a",
        installationId: "inst-2",
      });
      deferredStarted = new Promise<void>((resolve) => {
        deferredStartedResolve = resolve;
      });
      mode = "defer_ok";
      const refreshRepairOk = registry.refreshConnection("ws-race-2");
      await deferredStarted;
      await registry.connectPaired({
        id: "ws-race-2",
        name: "Race 2",
        baseUrl: server.baseUrl,
        token: "oe_user_b",
        installationId: "inst-2",
      });
      assert.equal(registry.getConnection("ws-race-2")?.memberId, "mem-b");
      assert.equal(registry.getToken("ws-race-2"), "oe_user_b");

      deferredRef.release?.();
      await refreshRepairOk;
      assert.equal(registry.getConnection("ws-race-2")?.status, "connected");
      assert.equal(registry.getConnection("ws-race-2")?.memberId, "mem-b");
      assert.equal(registry.getToken("ws-race-2"), "oe_user_b");

      // Case 3: Delayed refresh of A (401 Unauthorized) finishes AFTER re-pair as B -> does NOT revoke B
      mode = "offline";
      await registry.connectPaired({
        id: "ws-race-3",
        name: "Race 3",
        baseUrl: server.baseUrl,
        token: "oe_user_a",
        installationId: "inst-3",
      });
      deferredStarted = new Promise<void>((resolve) => {
        deferredStartedResolve = resolve;
      });
      mode = "defer_401";
      const refreshRepair401 = registry.refreshConnection("ws-race-3");
      await deferredStarted;
      await registry.connectPaired({
        id: "ws-race-3",
        name: "Race 3",
        baseUrl: server.baseUrl,
        token: "oe_user_b",
        installationId: "inst-3",
      });
      assert.equal(registry.getConnection("ws-race-3")?.status, "connected");
      assert.equal(registry.getToken("ws-race-3"), "oe_user_b");

      deferredRef.release?.();
      await refreshRepair401;
      assert.equal(registry.getConnection("ws-race-3")?.status, "connected");
      assert.equal(registry.getConnection("ws-race-3")?.memberId, "mem-b");
      assert.equal(registry.getToken("ws-race-3"), "oe_user_b");
    } finally {
      await server.close();
      await store.close();
    }
  });

  it("blocks refresh started DURING in-flight re-pairing (paired 401, local 200, local 401), guards setup failure, and clears local token on stop", async () => {
    const dir = makeTempDir("oe-conn-during-repair-");
    const store = await ThreadStore.open({ dbPath: path.join(dir, "threads.db") });

    let aBehavior: "offline" | "defer_401" | "defer_200" = "offline";
    let bDefer = false;
    let setupDeferError = false;
    let requestCount = 0;

    const aGate: { release: (() => void) | null } = { release: null };
    const bGate: { release: (() => void) | null } = { release: null };
    const setupGate: { release: (() => void) | null } = { release: null };
    let aStartedResolve: (() => void) | null = null;
    let bStartedResolve: (() => void) | null = null;
    let setupStartedResolve: (() => void) | null = null;

    let aStarted = new Promise<void>((r) => {
      aStartedResolve = r;
    });
    let bStarted = new Promise<void>((r) => {
      bStartedResolve = r;
    });
    let setupStarted = new Promise<void>((r) => {
      setupStartedResolve = r;
    });

    const server = await startTestServer(async (req, res) => {
      requestCount += 1;
      if (req.url === "/login" && req.method === "GET") {
        if (setupDeferError) {
          setupStartedResolve?.();
          await new Promise<void>((r) => {
            setupGate.release = r;
          });
          res.writeHead(503, { "Content-Type": "text/plain" });
          res.end("unavailable");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html><body>Sign in</body></html>");
        return;
      }
      if (req.url === "/api/actions" && req.method === "POST") {
        const auth = req.headers.authorization ?? "";
        if (auth === "Bearer oe_user_b") {
          if (bDefer) {
            bStartedResolve?.();
            await new Promise<void>((r) => {
              bGate.release = r;
            });
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              result: {
                memberId: "mem-b",
                role: "owner",
                organizationId: "org-1",
                tokenId: "tok-b",
              },
            }),
          );
          return;
        }
        if (aBehavior === "offline") {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "offline" }));
          return;
        }
        const behavior = aBehavior;
        aStartedResolve?.();
        await new Promise<void>((r) => {
          aGate.release = r;
        });
        if (behavior === "defer_401") {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "revoked" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: {
              memberId: "mem-a",
              role: "owner",
              organizationId: "org-1",
              tokenId: "tok-a",
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const registry = new WorkspaceConnectionRegistry({ store });

      // 1. Paired: re-pair B starts BEFORE refresh(A), B commits, delayed A returns 401 -> B stays connected!
      await registry.connectPaired({
        id: "ws-during",
        name: "During",
        baseUrl: server.baseUrl,
        token: "oe_user_a",
        installationId: "inst-d1",
      });
      assert.equal(registry.getConnection("ws-during")?.status, "offline");

      bDefer = true;
      aBehavior = "defer_401";
      const pairB = registry.connectPaired({
        id: "ws-during",
        name: "During",
        baseUrl: server.baseUrl,
        token: "oe_user_b",
        installationId: "inst-d1",
      });
      await bStarted;
      const refreshA = registry.refreshConnection("ws-during");
      await aStarted;

      bGate.release?.();
      await pairB;
      assert.equal(registry.getConnection("ws-during")?.status, "connected");
      assert.equal(registry.getToken("ws-during"), "oe_user_b");

      aGate.release?.();
      await refreshA;
      assert.equal(registry.getConnection("ws-during")?.status, "connected");
      assert.equal(registry.getConnection("ws-during")?.memberId, "mem-b");
      assert.equal(registry.getToken("ws-during"), "oe_user_b");

      // 2. Local: re-pair B starts BEFORE refresh(A), B commits, delayed A returns 200 -> B stays connected!
      aBehavior = "offline";
      bDefer = false;
      await registry.connectLocal({
        baseUrl: server.baseUrl,
        personalToken: "oe_user_a",
        installationId: "inst-loc",
      });
      assert.equal(registry.getConnection("local")?.status, "offline");

      aStarted = new Promise<void>((r) => {
        aStartedResolve = r;
      });
      bStarted = new Promise<void>((r) => {
        bStartedResolve = r;
      });
      bDefer = true;
      aBehavior = "defer_200";
      const localB = registry.connectLocal({
        baseUrl: server.baseUrl,
        personalToken: "oe_user_b",
        installationId: "inst-loc",
      });
      await bStarted;
      const refreshLocal200 = registry.refreshConnection("local");
      await aStarted;

      bGate.release?.();
      await localB;
      assert.equal(registry.getConnection("local")?.memberId, "mem-b");
      assert.equal(registry.getToken("local"), "oe_user_b");

      aGate.release?.();
      await refreshLocal200;
      assert.equal(registry.getConnection("local")?.status, "connected");
      assert.equal(registry.getConnection("local")?.memberId, "mem-b");
      assert.equal(registry.getToken("local"), "oe_user_b");

      // 3. Local: re-pair B starts BEFORE refresh(A), B commits, delayed A returns 401 -> B stays connected!
      aBehavior = "offline";
      bDefer = false;
      await registry.connectLocal({
        baseUrl: server.baseUrl,
        personalToken: "oe_user_a",
        installationId: "inst-loc",
      });
      aStarted = new Promise<void>((r) => {
        aStartedResolve = r;
      });
      bStarted = new Promise<void>((r) => {
        bStartedResolve = r;
      });
      bDefer = true;
      aBehavior = "defer_401";
      const localB2 = registry.connectLocal({
        baseUrl: server.baseUrl,
        personalToken: "oe_user_b",
        installationId: "inst-loc",
      });
      await bStarted;
      const refreshLocal401 = registry.refreshConnection("local");
      await aStarted;

      bGate.release?.();
      await localB2;
      aGate.release?.();
      await refreshLocal401;
      assert.equal(registry.getConnection("local")?.status, "connected");
      assert.equal(registry.getConnection("local")?.memberId, "mem-b");
      assert.equal(registry.getToken("local"), "oe_user_b");

      // 4. Stale checkLocalSetupAvailable exception does not overwrite newer connected Local Mode B
      setupDeferError = true;
      bDefer = false;
      setupStarted = new Promise<void>((r) => {
        setupStartedResolve = r;
      });
      const oldSetupAttempt = registry.connectLocal({
        baseUrl: server.baseUrl,
        installationId: "inst-loc",
      });
      await setupStarted;
      await registry.connectLocal({
        baseUrl: server.baseUrl,
        personalToken: "oe_user_b",
        installationId: "inst-loc",
      });
      assert.equal(registry.getConnection("local")?.status, "connected");
      assert.equal(registry.getToken("local"), "oe_user_b");

      setupGate.release?.();
      await oldSetupAttempt;
      assert.equal(registry.getConnection("local")?.status, "connected");
      assert.equal(registry.getConnection("local")?.memberId, "mem-b");
      assert.equal(registry.getToken("local"), "oe_user_b");

      // 5. Explicit Local Mode stop clears in-memory token AND invalidates an in-flight delayed 200 OK refresh
      aBehavior = "offline";
      bDefer = false;
      await registry.connectLocal({
        baseUrl: server.baseUrl,
        personalToken: "oe_user_a",
        installationId: "inst-loc",
      });
      assert.equal(registry.getConnection("local")?.status, "offline");
      assert.equal(registry.getToken("local"), null);
      aStarted = new Promise<void>((r) => {
        aStartedResolve = r;
      });
      aBehavior = "defer_200";
      const delayedLocalRefresh = registry.refreshConnection("local");
      await aStarted;
      await registry.markOffline("local", { clearToken: true });
      aGate.release?.();
      await delayedLocalRefresh;
      assert.equal(registry.getConnection("local")?.status, "offline");
      assert.equal(registry.getToken("local"), null);
      assert.equal(registry.getClient("local"), null);
      const beforeRefreshRequests = requestCount;
      await registry.refreshConnection("local");
      assert.equal(requestCount, beforeRefreshRequests);

      // 6. Rejected SQLite persistence during markOffline still clears in-memory credentials first
      const failingStore = {
        getConnection: async () => null,
        listConnections: async () => [],
        upsertConnection: async () => {
          throw new Error("SQLITE_BUSY");
        },
      } as unknown as ThreadStore;
      const failReg = new WorkspaceConnectionRegistry({ store: failingStore });
      aBehavior = "offline";
      bDefer = false;
      await assert.rejects(
        () =>
          failReg.connectLocal({
            baseUrl: server.baseUrl,
            personalToken: "oe_user_b",
            installationId: "inst-fail-db",
          }),
        /SQLITE_BUSY/,
      );
      assert.equal(failReg.getToken("local"), "oe_user_b");
      let stoppedRuntime = false;
      try {
        await failReg
          .markOffline("local", { clearToken: true })
          .catch(() => {});
      } finally {
        stoppedRuntime = true;
      }
      assert.equal(stoppedRuntime, true);
      assert.equal(failReg.getConnection("local")?.status, "offline");
      assert.equal(failReg.getToken("local"), null);
      assert.equal(failReg.getClient("local"), null);
    } finally {
      await server.close();
      await store.close();
    }
  });
});
