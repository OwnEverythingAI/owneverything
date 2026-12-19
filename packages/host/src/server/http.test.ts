import { test } from "node:test";
import assert from "node:assert/strict";
import { AccessError, type AuthConfig } from "@owneverything/core/auth";
import { handleAction } from "./http.ts";
import type { Workspace } from "./workspace.ts";

test("handleAction enforces Origin for cookies, allows Origin-less Bearer oe_user_ (stripping cookies), and fails closed otherwise", async () => {
  const config: AuthConfig = {
    mode: "local",
    baseURL: "http://127.0.0.1:3000",
    secret: "test-secret-not-for-production-".repeat(2),
    organizationId: "org-1",
  };

  let executedAction: string | null = null;
  let seenHeaders: Headers | null = null;

  const mockWorkspace = {
    config,
    platform: {
      runtime: {
        execute: async (action: string) => {
          executedAction = action;
          return { ok: true };
        },
      },
    },
    principal: async (headers: Headers) => {
      seenHeaders = headers;
      const auth = headers.get("authorization");
      if (auth === "Bearer oe_user_validToken1234567890") {
        return {
          organizationId: "org-1",
          actor: {
            kind: "user" as const,
            id: "user-1",
            personalAi: {
              tokenId: "tok-1",
              name: "Desktop",
              authMethod: "token" as const,
            },
          },
          permissions: ["crm:read"],
        };
      }
      if (headers.get("cookie")) {
        return {
          organizationId: "org-1",
          actor: { kind: "user" as const, id: "user-1" },
          permissions: ["crm:read"],
        };
      }
      throw new AccessError(401, "Sign in to continue");
    },
  } as unknown as Workspace;

  const post = (headers: Record<string, string>) =>
    handleAction(
      new Request("http://127.0.0.1:3000/api/actions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify({ action: "crm.company.list", input: {} }),
      }),
      mockWorkspace,
    );

  // 1. Origin: null without auth -> 401
  const noAuth = await post({});
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.headers.get("Vary"), "Origin");

  // 2. Origin: null with cookie only (even with Sec-Fetch-Site: same-origin) -> 403 on POST /api/actions
  const cookieOnly = await post({ cookie: "session=abc" });
  assert.equal(cookieOnly.status, 403);
  assert.equal(cookieOnly.headers.get("Vary"), "Origin");

  const cookieSameOriginPost = await post({
    cookie: "session=abc",
    "sec-fetch-site": "same-origin",
  });
  assert.equal(cookieSameOriginPost.status, 403);
  assert.equal(cookieSameOriginPost.headers.get("Vary"), "Origin");

  // 3. Origin: null with non-oe_user_ Bearer -> 401
  const runBearer = await post({ authorization: "Bearer oe_run_bad123" });
  assert.equal(runBearer.status, 401);

  // 4. Mismatched Origin even with valid oe_user_ Bearer -> 403
  const badOriginBearer = await post({
    origin: "https://evil.example",
    authorization: "Bearer oe_user_validToken1234567890",
  });
  assert.equal(badOriginBearer.status, 403);

  // 5. Origin: null with invalid oe_user_ Bearer -> 401
  const invalidPersonalBearer = await post({
    authorization: "Bearer oe_user_invalidToken",
  });
  assert.equal(invalidPersonalBearer.status, 401);

  // 6. Origin: null with valid oe_user_ Bearer (and even stray cookie) -> 200, cookie stripped
  executedAction = null;
  const okBearer = await post({
    authorization: "Bearer oe_user_validToken1234567890",
    cookie: "session=should_be_stripped",
  });
  assert.equal(okBearer.status, 200);
  assert.equal(okBearer.headers.get("Vary"), "Origin");
  assert.equal(okBearer.headers.get("Cache-Control"), "no-store");
  assert.equal(executedAction, "crm.company.list");
  assert.equal(seenHeaders!.get("cookie"), null);
});

test("handleAction forwards pairedScheduleLease when both schedule headers are non-empty and ignores partial/empty headers", async () => {
  const config: AuthConfig = {
    mode: "local",
    baseURL: "http://127.0.0.1:3000",
    secret: "test-secret-not-for-production-".repeat(2),
    organizationId: "org-1",
  };

  let capturedOptions: unknown = Symbol("unset");
  const mockWorkspace = {
    config,
    platform: {
      runtime: {
        execute: async (
          _action: string,
          _input: unknown,
          _principal: unknown,
          _idempotencyKey?: string,
          options?: unknown,
        ) => {
          capturedOptions = options;
          return { ok: true };
        },
      },
    },
    principal: async () => ({
      organizationId: "org-1",
      actor: { kind: "user" as const, id: "user-1" },
      permissions: ["crm:read"],
    }),
  } as unknown as Workspace;

  const postWithHeaders = (extraHeaders: Record<string, string>) =>
    handleAction(
      new Request("http://127.0.0.1:3000/api/actions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer oe_user_validToken1234567890",
          ...extraHeaders,
        },
        body: JSON.stringify({ action: "crm.company.list", input: {} }),
      }),
      mockWorkspace,
    );

  // 1. Both headers present -> trimmed pairedScheduleLease passed
  const withBoth = await postWithHeaders({
    "x-owneverything-schedule-run-id": "  sched-run-123  ",
    "x-owneverything-schedule-lease": "  lease-tok-456  ",
  });
  assert.equal(withBoth.status, 200);
  assert.deepEqual(capturedOptions, {
    pairedScheduleLease: {
      scheduleRunId: "sched-run-123",
      leaseToken: "lease-tok-456",
    },
  });

  // 2. Partial header (only run id) -> omitted
  const onlyRunId = await postWithHeaders({
    "x-owneverything-schedule-run-id": "sched-run-123",
  });
  assert.equal(onlyRunId.status, 200);
  assert.equal(capturedOptions, undefined);

  // 3. Partial header (only lease) -> omitted
  const onlyLease = await postWithHeaders({
    "x-owneverything-schedule-lease": "lease-tok-456",
  });
  assert.equal(onlyLease.status, 200);
  assert.equal(capturedOptions, undefined);

  // 4. Whitespace-only headers -> omitted
  const blankHeaders = await postWithHeaders({
    "x-owneverything-schedule-run-id": "   ",
    "x-owneverything-schedule-lease": "\t",
  });
  assert.equal(blankHeaders.status, 200);
  assert.equal(capturedOptions, undefined);
});
