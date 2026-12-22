import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createDb, migrateCore, type Db } from "../db/index.ts";
import { setWorkspaceAppEnabled } from "../workspace/apps.ts";
import {
  personalTokenHash,
} from "../workspace/personal-tokens.ts";
import { personalMcpTokens } from "../workspace/personal-token-schema.ts";
import { setMembership } from "./admin.ts";
import {
  AccessError,
  DEFAULT_SESSION_TTL_SECONDS,
  DEFAULT_SESSION_UPDATE_AGE_SECONDS,
  createAuth,
  requirePrincipal,
  requirePrincipalOrPersonalToken,
  type RolePermissions,
} from "./index.ts";
import { memberships, user } from "./schema.ts";

const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";
let db: Db;
let closeDb: (() => Promise<void>) | undefined;

before(async () => {
  if (!url) return;
  ({ db, close: closeDb } = createDb(url));
  await migrateCore(db);
});

after(async () => {
  await closeDb?.();
});

test("createAuth configures 30-day default and custom sliding session TTLs with cookieCache disabled", () => {
  const fakeDb = {} as Db;
  const defaultAuth = createAuth(fakeDb, {
    mode: "local",
    baseURL: "http://127.0.0.1:3000",
    secret: "test-secret-not-for-production-".repeat(2),
    organizationId: "org-session-default",
  });
  assert.equal(
    defaultAuth.options.session?.expiresIn,
    DEFAULT_SESSION_TTL_SECONDS,
  );
  assert.equal(
    defaultAuth.options.session?.updateAge,
    DEFAULT_SESSION_UPDATE_AGE_SECONDS,
  );
  assert.equal(defaultAuth.options.session?.cookieCache?.enabled, false);

  const shortAuth = createAuth(fakeDb, {
    mode: "local",
    baseURL: "http://127.0.0.1:3000",
    secret: "test-secret-not-for-production-".repeat(2),
    organizationId: "org-session-short",
    sessionTtlSeconds: 3600,
  });
  assert.equal(shortAuth.options.session?.expiresIn, 3600);
  assert.equal(shortAuth.options.session?.updateAge, 900);
});

test("requirePrincipalOrPersonalToken fails closed without session or valid oe_user_ token", async () => {
  const fakeAuth = {
    policyVersion: "v1",
    api: { getSession: async () => null },
  } as unknown as Parameters<typeof requirePrincipalOrPersonalToken>[1];
  const fakeDb = {} as Db;
  const roles: RolePermissions = { owner: [], editor: [], viewer: [] };

  await assert.rejects(
    () =>
      requirePrincipalOrPersonalToken(
        fakeDb,
        fakeAuth,
        "org-1",
        new Headers(),
        roles,
      ),
    (err) => err instanceof AccessError && err.status === 401,
  );

  await assert.rejects(
    () =>
      requirePrincipalOrPersonalToken(
        fakeDb,
        fakeAuth,
        "org-1",
        new Headers({ authorization: "Bearer oe_run_notPersonal123" }),
        roles,
      ),
    (err) => err instanceof AccessError && err.status === 401,
  );

  await assert.rejects(
    () =>
      requirePrincipalOrPersonalToken(
        fakeDb,
        fakeAuth,
        "org-1",
        new Headers({ authorization: "Basic dXNlcjpwYXNz" }),
        roles,
      ),
    (err) => err instanceof AccessError && err.status === 401,
  );
});

test(
  "requirePrincipalOrPersonalToken authenticates oe_user_ tokens, attaches personalAi actor, filters enabled apps, and fails closed on revocation/non-member",
  { skip },
  async () => {
    const organizationId = `auth-pt-${randomUUID()}`;
    const userId = randomUUID();
    const now = new Date();
    await db.insert(user).values({
      id: userId,
      name: "Paired Member",
      email: `${userId}@example.test`,
      createdAt: now,
      updatedAt: now,
    });
    await setMembership(db, organizationId, userId, "editor");

    const auth = createAuth(db, {
      mode: "local",
      baseURL: "http://127.0.0.1:3000",
      secret: "test-secret-not-for-production-".repeat(2),
      organizationId,
    });
    const roles: RolePermissions = {
      owner: ["customer:read", "deal:read", "agents:paired"],
      editor: ["customer:read", "deal:read", "agents:paired"],
      viewer: ["customer:read"],
    };

    const secret = `oe_user_${"A".repeat(43)}`;
    const tokenId = randomUUID();
    await db.insert(personalMcpTokens).values({
      organizationId,
      id: tokenId,
      userId,
      name: "Desktop Sidecar",
      authMethod: "token",
      clientId: null,
      secretHash: personalTokenHash(secret),
      expiresAt: null,
    });

    // crm is disabled initially -> deal:read filtered out, customer:read & agents:paired kept.
    // Cookie-only requirePrincipal must reject Bearer oe_user_ while requirePrincipalOrPersonalToken accepts it.
    await assert.rejects(
      () =>
        requirePrincipal(
          db,
          auth,
          organizationId,
          new Headers({ authorization: `Bearer ${secret}` }),
          roles,
        ),
      (err) => err instanceof AccessError && err.status === 401,
    );

    const p1 = await requirePrincipalOrPersonalToken(
      db,
      auth,
      organizationId,
      new Headers({ authorization: `Bearer ${secret}` }),
      roles,
    );
    assert.equal(p1.organizationId, organizationId);
    assert.deepEqual(p1.actor, {
      kind: "user",
      id: userId,
      personalAi: {
        tokenId,
        name: "Desktop Sidecar",
        authMethod: "token",
      },
    });
    assert.deepEqual(p1.permissions, ["customer:read", "agents:paired"]);

    // Enable crm -> deal:read appears.
    await setWorkspaceAppEnabled(db, organizationId, "crm", true);
    const p2 = await requirePrincipalOrPersonalToken(
      db,
      auth,
      organizationId,
      new Headers({ authorization: `Bearer ${secret}` }),
      roles,
    );
    assert.deepEqual(p2.permissions, [
      "customer:read",
      "deal:read",
      "agents:paired",
    ]);

    // Wrong organizationId fails closed.
    await assert.rejects(
      () =>
        requirePrincipalOrPersonalToken(
          db,
          auth,
          `other-${organizationId}`,
          new Headers({ authorization: `Bearer ${secret}` }),
          roles,
        ),
      (err) => err instanceof AccessError && err.status === 401,
    );

    // Revoking token fails closed.
    await db
      .update(personalMcpTokens)
      .set({ revokedAt: new Date(), secretHash: null })
      .where(
        and(
          eq(personalMcpTokens.organizationId, organizationId),
          eq(personalMcpTokens.id, tokenId),
        ),
      );
    await assert.rejects(
      () =>
        requirePrincipalOrPersonalToken(
          db,
          auth,
          organizationId,
          new Headers({ authorization: `Bearer ${secret}` }),
          roles,
        ),
      (err) => err instanceof AccessError && err.status === 401,
    );

    // Removing membership fails closed even for another active token.
    const secret2 = `oe_user_${"B".repeat(43)}`;
    await db.insert(personalMcpTokens).values({
      organizationId,
      id: randomUUID(),
      userId,
      name: "Desktop Sidecar 2",
      authMethod: "token",
      clientId: null,
      secretHash: personalTokenHash(secret2),
      expiresAt: null,
    });
    await db
      .delete(memberships)
      .where(
        and(
          eq(memberships.organizationId, organizationId),
          eq(memberships.userId, userId),
        ),
      );
    await assert.rejects(
      () =>
        requirePrincipalOrPersonalToken(
          db,
          auth,
          organizationId,
          new Headers({ authorization: `Bearer ${secret2}` }),
          roles,
        ),
      (err) => err instanceof AccessError && err.status === 401,
    );
  },
);
