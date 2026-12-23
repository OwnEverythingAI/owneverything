/**
 * @owneverything/testing
 *
 * A small harness for plugin and integration tests. It returns plain helpers
 * and never imports a test runner, so it works with `node:test` or any other
 * runner. Server code only: it imports `@owneverything/host/server`, never
 * browser entries.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AppId, PluginManifest } from "@owneverything/contracts";
import {
  ActionError,
  setWorkspaceAppEnabled,
  type OutboxOptions,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import {
  user,
  type Role,
  type RolePermissions,
} from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import { createPlatform, type Platform } from "@owneverything/host/server";

export type { Platform };

/** The `{ skip }` option for database tests: they skip when `DATABASE_URL` is unset. */
export function skipWithoutDatabase(): { skip: string | false } {
  return {
    skip: process.env["DATABASE_URL"] ? false : "DATABASE_URL not set",
  };
}

/**
 * Integration tests write rows, and some platform tests clear shared tables
 * such as the outbox. Refuse any database whose name does not say it is
 * disposable, unless `OWNEVERYTHING_ALLOW_TEST_DATABASE=1` is set.
 */
export function assertDisposableDatabase(databaseUrl: string): void {
  if (process.env["OWNEVERYTHING_ALLOW_TEST_DATABASE"] === "1") return;
  let name: string;
  try {
    name = decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
  } catch {
    throw new Error("DATABASE_URL is not a valid connection URL");
  }
  if (!/test|disposable/i.test(name))
    throw new Error(
      `Refusing to run tests against database "${name}". Use a database whose name contains "test" or "disposable" (for example owneverything_test), or set OWNEVERYTHING_ALLOW_TEST_DATABASE=1 for a database you are certain is disposable.`,
    );
}

/**
 * Build the platform from a plugin list without connecting to a database.
 * Installing fails on an incompatible `apiVersion`, an undeclared action or
 * permission, an unknown override target, or two overrides for one action.
 * Call `close()` when done.
 */
export function composePlatform(plugins: readonly ServerPlugin[]): Platform {
  // createDb is lazy, so this URL is never used to connect.
  return createPlatform("postgres://unused:unused@localhost/unused", plugins);
}

export interface TestPlatformOptions {
  /** The ordered plugin list, as in `src/composition/server.ts`. */
  plugins: readonly ServerPlugin[];
  /** Defaults to `process.env.DATABASE_URL`. */
  databaseUrl?: string;
  /** Run core and plugin migrations. Defaults to true; repeated calls are cached per process. */
  migrate?: boolean;
  /** Reuse a workspace, for example to reopen it with a different plugin list. Defaults to a fresh random ID. */
  organizationId?: string;
  /** Catalog/starter apps to enable in `workspace_apps` for this test organization. */
  enableApps?: readonly AppId[];
  outbox?: OutboxOptions;
}

export interface TestPlatform {
  platform: Platform;
  /** A fresh workspace per call, so tests isolate by workspace on one shared database. */
  organizationId: string;
  close(): Promise<void>;
}

const migrated = new Map<string, Promise<void>>();

/** A platform on a disposable database with a fresh workspace ID. */
export async function createTestPlatform(
  options: TestPlatformOptions,
): Promise<TestPlatform> {
  const databaseUrl = options.databaseUrl ?? process.env["DATABASE_URL"];
  if (!databaseUrl)
    throw new Error(
      "Set DATABASE_URL to a disposable database, or skip the test with skipWithoutDatabase()",
    );
  assertDisposableDatabase(databaseUrl);
  const platform = createPlatform(
    databaseUrl,
    options.plugins,
    options.outbox ?? {},
  );
  const organizationId = options.organizationId ?? randomUUID();
  try {
    if (options.migrate ?? true) {
      // Migrations are idempotent; the cache only avoids repeating them for
      // the same database and plugin list within one test process.
      const key = `${databaseUrl}\n${options.plugins.map((p) => p.manifest.name).join(",")}`;
      let done = migrated.get(key);
      if (!done) {
        done = platform.migrate();
        migrated.set(key, done);
        done.catch(() => migrated.delete(key));
      }
      await done;
    }
    if (options.enableApps?.length) {
      await enableApps(platform, organizationId, options.enableApps);
    }
  } catch (error) {
    await platform.close();
    throw error;
  }
  return {
    platform,
    organizationId,
    close: () => platform.close(),
  };
}

/** Enable one or more catalog/starter apps in `workspace_apps` for `organizationId`. */
export async function enableApps(
  platform: Pick<Platform, "db">,
  organizationId: string,
  appIds: readonly AppId[],
): Promise<void> {
  for (const appId of appIds) {
    await setWorkspaceAppEnabled(platform.db, organizationId, appId, true);
  }
}

/**
 * Permissions only service principals receive: the invitation acceptance
 * flow (`team:accept`), the deal-won onboarding handoff (`onboarding:run`),
 * explicitly granted channel publishing (`messaging:automate`), the managed
 * model worker (`agents:run`), Slack capture (`memory:capture`), the Memory
 * reply worker (`memory:send`), alert intake (`ops:ingest`), GitHub intake (`github:ingest`), the
 * automations worker (`automations:run`), the remote plugin worker and
 * run credentials (`remote-plugins:run`, `remote-plugins:report`), the
 * calendar subscription feed route (`calendar:serve`), the Support SLA
 * sweep (`support:sla`), Support's reply worker and inbound mail webhook
 * (`support:mail`), the Calendar reminder sweep (`calendar:remind`),
 * notification producers (`notification:create`, ADR 0054), the out-of-app
 * delivery worker (`notification:deliver`, ADR 0063) and the audit retention job
 * (`audit:retain`, ADR 0060).
 */
export const SERVICE_ONLY_PERMISSIONS: readonly string[] = [
  "inbox:run",
  "team:accept",
  "onboarding:run",
  "messaging:automate",
  "memory:capture",
  "memory:send",
  "ops:ingest",
  "github:ingest",
  "agents:run",
  "agents:report",
  "automations:run",
  "remote-plugins:run",
  "remote-plugins:report",
  "calendar:serve",
  "support:sla",
  "support:mail",
  "billing:mail",
  "broadcasts:mail",
  "broadcasts:ingest",
  "calendar:remind",
  "notification:create",
  "notification:deliver",
  "audit:retain",
  "capture:ingest",
  "capture:confirm",
  "suppression:reconcile",
  "suppression:mirror",
  "email:dispatch",
  "outbound:run",
];

/**
 * Non-read permissions that only act on the holder's own resources and that
 * viewers therefore receive: managing one's own calendar subscription links.
 */
export const VIEWER_SELF_PERMISSIONS: readonly string[] = [
  "calendar:feed",
  "personal-token:self",
];

/**
 * A default role map built from installed manifests:
 * - owner: every declared permission except service-only ones;
 * - editor: the owner's permissions without team, configuration, agent, credential or remote plugin administration, or the workspace audit trail;
 * - viewer: the editor's `*:read` permissions plus `VIEWER_SELF_PERMISSIONS`.
 * Prefer passing your composition's real `rolePermissions` to `createMember`.
 */
export function defaultRolePermissions(
  manifests: readonly Pick<PluginManifest, "permissions">[],
): RolePermissions {
  const owner = [
    ...new Set(manifests.flatMap((manifest) => manifest.permissions)),
  ].filter((permission) => !SERVICE_ONLY_PERMISSIONS.includes(permission));
  const editor = owner.filter(
    (permission) =>
      ![
        "team:manage", "configuration:publish",
        "agents:manage", "agent:manage", "app:manage", "approval:read", "approval:manage", "memory:configure",
        "inbox:manage", "support:manage", "billing:manage", "broadcasts:manage", "ops:configure", "github:configure", "remote-plugins:manage",
        "outbound:manage", "studio:manage", "remote-plugins:read", "audit:read", "email:manage",
      ].includes(permission),
  );
  const viewer = editor.filter(
    (permission) =>
      permission.endsWith(":read") || VIEWER_SELF_PERMISSIONS.includes(permission),
  );
  return { owner, editor, viewer };
}

export interface Member {
  userId: string;
  principal: Principal;
}

/**
 * Insert a user and give it a workspace role, then return a principal with
 * that role's permissions. Uses the default role map unless one is supplied.
 */
export async function createMember(
  platform: Platform,
  organizationId: string,
  role: Role,
  options: { name?: string; rolePermissions?: RolePermissions } = {},
): Promise<Member> {
  const userId = randomUUID();
  const now = new Date();
  await platform.db.insert(user).values({
    id: userId,
    name: options.name ?? `Test ${role}`,
    email: `${userId}@example.test`,
    emailVerified: false,
    createdAt: now,
    updatedAt: now,
  });
  await setMembership(platform.db, organizationId, userId, role);
  const roles =
    options.rolePermissions ??
    defaultRolePermissions(platform.actions.plugins.list());
  return {
    userId,
    principal: {
      organizationId,
      actor: { kind: "user", id: userId },
      permissions: roles[role],
    },
  };
}

/** A trusted service principal, such as an event subscriber or operator script. */
export function servicePrincipal(
  organizationId: string,
  permissions: readonly string[],
  id = "test-service",
): Principal {
  return { organizationId, actor: { kind: "service", id }, permissions };
}

/** An agent principal; `runId` ties its actions to one agent run. */
export function agentPrincipal(
  organizationId: string,
  permissions: readonly string[],
  id = "test-agent",
  runId?: string,
  options?: Pick<Principal, "allowedActions" | "autonomyPolicy" | "approvalReason">,
): Principal {
  return {
    organizationId,
    actor:
      runId === undefined
        ? { kind: "agent", id }
        : { kind: "agent", id, runId },
    permissions,
    ...(options?.allowedActions ? { allowedActions: options.allowedActions } : {}),
    ...(options?.autonomyPolicy ? { autonomyPolicy: options.autonomyPolicy } : {}),
    ...(options?.approvalReason ? { approvalReason: options.approvalReason } : {}),
  };
}

/** Bind a principal: `call(platform, owner)("crm.company.create", { name })`. A fresh retry key is used unless one is given. */
export function call(platform: Platform, principal: Principal) {
  return (action: string, input: unknown, key: string = randomUUID()) =>
    platform.runtime.execute(action, input, principal, key);
}

/** Assert that an action fails with an `ActionError` of this code, optionally matching its message. Returns the error. */
export async function expectActionError(
  promise: Promise<unknown>,
  code: ActionError["code"],
  messagePattern?: RegExp,
): Promise<ActionError> {
  let caught: unknown;
  await assert.rejects(promise, (error) => {
    caught = error;
    return true;
  });
  assert.ok(
    caught instanceof ActionError,
    `Expected an ActionError ${code}, got ${String(caught)}`,
  );
  assert.equal(caught.code, code, caught.message);
  if (messagePattern) assert.match(caught.message, messagePattern);
  return caught;
}

/** Deliver pending outbox events now, so subscribers run before the next assertion. Returns how many were processed. */
export function drainEvents(platform: Platform): Promise<number> {
  return platform.events.drain();
}

/** Pending and failed outbox counts plus up to 50 dead-lettered events, for asserting on failures. */
export function inspectEvents(platform: Platform) {
  return platform.events.inspect();
}
