import { test } from "node:test";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { setWorkspaceAppEnabled } from "@owneverything/core";
import {
  createAuth,
  requirePrincipal,
  type AuthConfig,
} from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import { CompanyRecord } from "@owneverything/contracts";
import {
  LIVE_EVENTS_CHANNEL,
  LiveEventsBroker,
  handleLiveEvents,
  hintsFromCommittedMutation,
  type InvalidationHint,
} from "@owneverything/host/server";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { createPlatform, defaultPlugins } from "./platform.ts";
import { rolePermissions } from "./workspace.ts";

const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";
const origin = "http://127.0.0.1:3000";
const secret = "test-secret-not-for-production-".repeat(2);
const password = "Local-test-password-9284";

test("createPlatform stays lazy with unused Postgres URL", async () => {
  const platform = createPlatform(
    "postgres://unused:unused@localhost/unused",
    defaultPlugins,
  );
  try {
    assert.equal(platform.liveEvents.subscriberCount, 0);
    assert.ok(platform.actions.describe().length > 0);
  } finally {
    await platform.close();
  }
});

test(
  "ActionRuntime + LiveEventsBroker delivers committed mutations over Postgres LISTEN/NOTIFY across brokers and ignores rollbacks/replays",
  { skip },
  async () => {
    const platformA = createPlatform(url!, [crm], {}, { enablePostgresListen: true });
    const platformB = createPlatform(url!, [crm], {}, { enablePostgresListen: true });
    const orgId = `live-${randomUUID()}`;
    const orgOther = `live-other-${randomUUID()}`;

    try {
      await platformA.migrate();
      await setWorkspaceAppEnabled(platformA.db, orgId, "crm", true);

      const receivedOnB: InvalidationHint[] = [];
      let notifiedResolve!: () => void;
      const gotNotification = new Promise<void>((resolve) => {
        notifiedResolve = resolve;
      });

      const unsub = platformB.liveEvents.subscribe(orgId, (hint) => {
        receivedOnB.push(hint);
        if (hint.module === "crm" && hint.entity === "company") {
          notifiedResolve();
        }
      });

      // Wait briefly for LISTEN connection to establish on platformB.
      await new Promise((r) => setTimeout(r, 150));

      const principal = {
        organizationId: orgId,
        actor: { kind: "user" as const, id: randomUUID() },
        permissions: crm.manifest.permissions,
      };
      const idempotencyKey = randomUUID();
      const created = CompanyRecord.parse(
        await platformA.runtime.execute(
          "crm.company.create",
          { name: "Cross Process Co" },
          principal,
          idempotencyKey,
        ),
      );

      await Promise.race([
        gotNotification,
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error("Timed out waiting for Postgres NOTIFY")),
            5_000,
          ),
        ),
      ]);

      assert.equal(receivedOnB.length, 1);
      assert.deepEqual(receivedOnB[0], {
        organizationId: orgId,
        module: "crm",
        entity: "company",
        id: created.id,
        kind: "created",
      });

      // Idempotent replay must NOT trigger a second invalidation.
      const replayed = CompanyRecord.parse(
        await platformA.runtime.execute(
          "crm.company.create",
          { name: "Cross Process Co" },
          principal,
          idempotencyKey,
        ),
      );
      assert.equal(replayed.id, created.id);

      // Failed mutation must NOT trigger an invalidation.
      await assert.rejects(() =>
        platformA.runtime.execute(
          "crm.company.create",
          { name: "" },
          principal,
          randomUUID(),
        ),
      );

      // Another org's publish must NOT reach orgId listener.
      await platformA.liveEvents.publish([
        {
          organizationId: orgOther,
          module: "crm",
          entity: "company",
          id: randomUUID(),
          kind: "created",
        },
      ]);

      await new Promise((r) => setTimeout(r, 150));
      assert.equal(receivedOnB.length, 1);

      unsub();
    } finally {
      await platformA.close();
      await platformB.close();
    }
  },
);

test(
  "GET /api/events authenticates session, streams org-scoped SSE invalidations, and closes on platform shutdown",
  { skip },
  async () => {
    const platform = createPlatform(url!, [crm]);
    const policy: AuthConfig = {
      mode: "local",
      baseURL: origin,
      secret,
      organizationId: `sse-${randomUUID()}`,
    };
    const auth = createAuth(platform.db, policy);
    const provisioner = createAuth(platform.db, policy, { provisioning: true });
    const email = `${randomUUID()}@example.test`;
    const workspace = {
      config: policy,
      platform,
      auth,
      principal: (headers: Headers) =>
        requirePrincipal(
          platform.db,
          auth,
          policy.organizationId,
          headers,
          rolePermissions,
        ),
    };

    try {
      await platform.migrate();
      await setWorkspaceAppEnabled(
        platform.db,
        policy.organizationId,
        "crm",
        true,
      );

      const createdUser = await provisioner.api.signUpEmail({
        body: { email, password, name: "SSE Tester" },
      });
      await setMembership(
        platform.db,
        policy.organizationId,
        createdUser.user.id,
        "editor",
      );

      const loginResponse = await auth.handler(
        new Request(`${origin}/api/auth/sign-in/email`, {
          method: "POST",
          headers: {
            origin,
            "content-type": "application/json",
            "x-real-ip": `198.18.${randomInt(1, 254)}.${randomInt(1, 254)}`,
          },
          body: JSON.stringify({ email, password }),
        }),
      );
      assert.equal(loginResponse.status, 200);
      const cookie = loginResponse.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");

      // Unauthenticated fails with 401.
      const unauth = await handleLiveEvents(
        new Request(`${origin}/api/events`),
        workspace,
      );
      assert.equal(unauth.status, 401);

      // Mismatched Origin fails with 403.
      const badOrigin = await handleLiveEvents(
        new Request(`${origin}/api/events`, {
          headers: { origin: "https://untrusted.example", cookie },
        }),
        workspace,
      );
      assert.equal(badOrigin.status, 403);

      // Authenticated SSE stream receives committed mutations for its org.
      const sseResponse = await handleLiveEvents(
        new Request(`${origin}/api/events`, {
          headers: { origin, cookie },
        }),
        workspace,
      );
      assert.equal(sseResponse.status, 200);
      assert.equal(
        sseResponse.headers.get("Content-Type"),
        "text/event-stream; charset=utf-8",
      );

      const reader = sseResponse.body!.getReader();
      const decoder = new TextDecoder();
      const banner = await reader.read();
      assert.equal(
        decoder.decode(banner.value),
        ": connected\n\nretry: 5000\n\n",
      );

      const principal = await workspace.principal(new Headers({ cookie }));
      const company = CompanyRecord.parse(
        await platform.runtime.execute(
          "crm.company.create",
          { name: "SSE Stream Co" },
          principal,
          randomUUID(),
        ),
      );

      const eventChunk = await reader.read();
      const text = decoder.decode(eventChunk.value);
      assert.match(text, /^event: invalidation\ndata: /);
      const hint = JSON.parse(
        text.replace(/^event: invalidation\ndata: /, "").trim(),
      ) as InvalidationHint;
      assert.deepEqual(hint, {
        organizationId: policy.organizationId,
        module: "crm",
        entity: "company",
        id: company.id,
        kind: "created",
      });

      // Platform close immediately closes open SSE stream.
      await platform.close();
      const ended = await reader.read();
      assert.equal(ended.done, true);
    } finally {
      await platform.close();
    }
  },
);

// Keep unused imports referenced for explicit contract coverage.
void LIVE_EVENTS_CHANNEL;
void LiveEventsBroker;
void hintsFromCommittedMutation;
