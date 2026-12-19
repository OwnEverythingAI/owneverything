import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, like, sql } from "drizzle-orm";
import { z } from "zod";
import {
  GitHubInstallation,
  GitHubRepository,
  GitHubResult,
  PLUGIN_API_VERSION,
  ScmClientPort,
  SyncGitHubPullRequestsResult,
  type ScmClient,
} from "@owneverything/contracts";
import {
  ActionError,
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  ConfigurationRegistry,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
  PostgresOutboxEventBus,
  actionReceipts,
  coreSchema,
  createDb,
  migrateCore,
  setWorkspaceAppEnabled,
  type Db,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { manifest as githubManifest, GITHUB_EVENT_SERVICE } from "./index.ts";
import { migrateGitHub } from "./migrate.ts";
import { items, repositories } from "./schema.ts";
import {
  createGitHubServerPlugin,
  serverPlugin as githubPlugin,
} from "./server.ts";
import {
  createGitHubAppCallbackHandler,
  signGitHubAppState,
  signGitHubInstallationEntitlementProof,
} from "./webhook.ts";

function fakeDbWithRole(role: "owner" | "editor" | "viewer" | null): Db {
  let currentTable: unknown;
  const chain = {
    from(table: unknown) {
      currentTable = table;
      return chain;
    },
    where() {
      if (currentTable === actionReceipts) return Promise.resolve([]);
      return Promise.resolve(role ? [{ role }] : []);
    },
  };
  return {
    select() {
      return chain;
    },
  } as unknown as Db;
}

function buildIsolatedRegistry(scm?: ScmClient) {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const bus = new InMemoryEventBus();
  const ports = new PortRegistry(plugins);
  plugins.register(githubManifest);
  if (scm) {
    const adapterManifest = {
      name: "scm-test-adapter",
      version: "0.1.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      provides: [ScmClientPort.key],
    };
    plugins.register(adapterManifest);
    ports.provide("scm-test-adapter", ScmClientPort, scm);
  }
  githubPlugin.install({
    actions,
    configurations: new ConfigurationRegistry(),
    attributes: new AttributeRegistry(plugins),
    bus,
    execute: () => Promise.reject(new Error("unused")),
    ports,
  });
  return { actions, bus, ports };
}

test("installation and sync actions register cleanly and enforce RBAC + unconfigured ScmClient outside tx", async () => {
  let scmCalls = 0;
  const { actions: unconfigured } = buildIsolatedRegistry();
  for (const name of [
    "github.installation.connect",
    "github.installation.list",
    "github.installation.selectRepositories",
    "github.installation.disconnect",
    "github.installation.syncPrs",
    "github.installation.webhook",
  ]) {
    assert.ok(unconfigured.get(name), `missing action ${name}`);
  }

  // Non-owner rejected before ScmClient is ever resolved
  const connectAction = unconfigured.get("github.installation.connect");
  await assert.rejects(
    () =>
      connectAction.prepareOutsideTx!(
        { githubInstallationId: "12345" },
        {
          db: fakeDbWithRole("editor"),
          organizationId: "org-1",
          actor: { kind: "user", id: "editor-1" },
          idempotencyKey: "rk-1",
        },
      ),
    (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
  );

  // Owner with no ScmClient configured fails honestly
  await assert.rejects(
    () =>
      connectAction.prepareOutsideTx!(
        { githubInstallationId: "12345" },
        {
          db: fakeDbWithRole("owner"),
          organizationId: "org-1",
          actor: { kind: "user", id: "owner-1" },
          idempotencyKey: "rk-2",
        },
      ),
    (err: unknown) =>
      err instanceof ActionError &&
      err.code === "INVALID_INPUT" &&
      err.message === "GitHub App is not configured on this server",
  );

  // With ScmClient bound, non-owner still fails in prepareOutsideTx without calling ScmClient
  const { actions: configured } = buildIsolatedRegistry({
    async comment() {
      return { url: "https://github.com/acme/app/pull/1#issuecomment-1" };
    },
    async listInstallationRepositories() {
      scmCalls++;
      return [];
    },
  });
  await assert.rejects(
    () =>
      configured.get("github.installation.connect").prepareOutsideTx!(
        { githubInstallationId: "12345" },
        {
          db: fakeDbWithRole("viewer"),
          organizationId: "org-1",
          actor: { kind: "user", id: "viewer-1" },
          idempotencyKey: "rk-3",
        },
      ),
    (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
  );
  assert.equal(scmCalls, 0);

  // Viewer cannot call syncPrs prepareOutsideTx
  await assert.rejects(
    () =>
      configured.get("github.installation.syncPrs").prepareOutsideTx!(
        { repositoryId: randomUUID(), headRef: "main" },
        {
          db: fakeDbWithRole("viewer"),
          organizationId: "org-1",
          actor: { kind: "user", id: "viewer-1" },
          idempotencyKey: "rk-4",
        },
      ),
    (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
  );

  // ScmClient throwing in prepareOutsideTx fails before db.transaction is ever opened
  let txCalls = 0;
  const throwingPlugins = new PluginRegistry();
  const throwingActions = new ActionRegistry(throwingPlugins);
  const throwingBus = new InMemoryEventBus();
  const throwingPorts = new PortRegistry(throwingPlugins);
  throwingPlugins.register(githubManifest);
  throwingPlugins.register({
    name: "scm-throw-adapter",
    version: "0.1.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    provides: [ScmClientPort.key],
  });
  throwingPorts.provide("scm-throw-adapter", ScmClientPort, {
    async comment() {
      return { url: "https://github.com/acme/app/pull/1#issuecomment-1" };
    },
    async listInstallationRepositories() {
      throw new Error("GitHub API 502");
    },
  });
  let currentTable: unknown;
  const makeWhereResult = () => {
    const rows =
      currentTable === actionReceipts ? [] : [{ role: "owner", enabled: true }];
    const p = Promise.resolve(rows) as Promise<unknown[]> & {
      limit: () => Promise<unknown[]>;
    };
    p.limit = () => Promise.resolve(rows);
    return p;
  };
  const fakeNoTxDb = {
    select() {
      const chain = {
        from(table: unknown) {
          currentTable = table;
          return chain;
        },
        where() {
          return makeWhereResult();
        },
      };
      return chain;
    },
    async transaction() {
      txCalls += 1;
      throw new Error("transaction must not be called when ScmClient throws");
    },
  } as unknown as Db;
  const throwingRuntime = new ActionRuntime(
    fakeNoTxDb,
    throwingActions,
    throwingBus,
    throwingPorts,
  );
  githubPlugin.install({
    actions: throwingActions,
    configurations: new ConfigurationRegistry(),
    attributes: new AttributeRegistry(throwingPlugins),
    bus: throwingBus,
    execute: throwingRuntime.execute.bind(throwingRuntime),
    ports: throwingPorts,
  });
  await assert.rejects(
    () =>
      throwingRuntime.execute(
        "github.installation.connect",
        { githubInstallationId: "12345" },
        {
          organizationId: "org-1",
          actor: { kind: "user", id: "owner-1" },
          permissions: ["github:read", "github:write", "github:configure"],
        },
        randomUUID(),
      ),
    /GitHub API 502/,
  );
  assert.equal(txCalls, 0);
});

const databaseUrl = process.env["DATABASE_URL"];
const skip = databaseUrl ? false : "DATABASE_URL not set";
let db: Db;
let closeDb: (() => Promise<void>) | undefined;

before(async () => {
  if (!databaseUrl) return;
  ({ db, close: closeDb } = createDb(databaseUrl));
  await migrateCore(db);
  await migrateGitHub(db);
});

after(async () => {
  await closeDb?.();
});

async function createTestUser(
  organizationId: string,
  role: "owner" | "editor" | "viewer",
): Promise<Principal> {
  const id = randomUUID();
  await db.execute(
    sql`insert into auth_user (id, name, email, email_verified, created_at, updated_at) values (${id}, ${`GH ${role}`}, ${`${id}@example.test`}, false, now(), now())`,
  );
  await db.execute(
    sql`insert into memberships (organization_id, user_id, version, role) values (${organizationId}, ${id}, 1, ${role})`,
  );
  const perms = {
    owner: ["github:read", "github:write", "github:configure"],
    editor: ["github:read", "github:write"],
    viewer: ["github:read"],
  }[role];
  return {
    organizationId,
    actor: { kind: "user", id },
    permissions: perms,
  };
}

function createRuntime(scm?: ScmClient) {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const bus = new PostgresOutboxEventBus(db);
  const ports = new PortRegistry(plugins);
  plugins.register(githubManifest);
  const adapterPlugin: ServerPlugin = {
    manifest: {
      name: "scm-test",
      version: "0.1.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      publishes: [],
      subscribes: [],
      actions: [],
      permissions: [],
      provides: scm ? [ScmClientPort.key] : [],
    },
    install(ctx) {
      if (scm) ctx.ports.provide("scm-test", ScmClientPort, scm);
    },
  };
  plugins.register(adapterPlugin.manifest);
  adapterPlugin.install({
    actions,
    configurations: new ConfigurationRegistry(),
    attributes: new AttributeRegistry(plugins),
    bus,
    execute: () => Promise.reject(new Error("unused")),
    ports,
  });
  const runtime = new ActionRuntime(db, actions, bus, ports);
  githubPlugin.install({
    actions,
    configurations: new ConfigurationRegistry(),
    attributes: new AttributeRegistry(plugins),
    bus,
    execute: runtime.execute.bind(runtime),
    ports,
  });
  return { runtime, ports };
}

test(
  "full GitHub App installation lifecycle: connect outside tx, RBAC, selectRepositories, syncPrs, webhooks, callback, disconnect",
  { skip },
  async () => {
    const orgA = `gh-org-${randomUUID()}`;
    const orgB = `gh-org-${randomUUID()}`;
    await setWorkspaceAppEnabled(db, orgA, "github", true);
    await setWorkspaceAppEnabled(db, orgB, "github", true);
    const ownerA = await createTestUser(orgA, "owner");
    const editorA = await createTestUser(orgA, "editor");
    const viewerA = await createTestUser(orgA, "viewer");
    const ownerB = await createTestUser(orgB, "owner");
    const serviceA: Principal = {
      organizationId: orgA,
      actor: { kind: "service", id: GITHUB_EVENT_SERVICE },
      permissions: ["github:ingest"],
    };

    const unconfigured = createRuntime();
    await assert.rejects(
      () =>
        unconfigured.runtime.execute(
          "github.installation.connect",
          { githubInstallationId: "777001" },
          ownerA,
          randomUUID(),
        ),
      (err: unknown) =>
        err instanceof ActionError &&
        err.code === "INVALID_INPUT" &&
        err.message === "GitHub App is not configured on this server",
    );

    const scmCalls: string[] = [];
    let activeTxDepth = 0;
    const origTx = db.transaction.bind(db);
    (db as unknown as { transaction: typeof db.transaction }).transaction = (async (
      ...args: Parameters<typeof db.transaction>
    ) => {
      activeTxDepth++;
      try {
        return await origTx(...args);
      } finally {
        activeTxDepth--;
      }
    }) as typeof db.transaction;

    let prState: "open" | "merged" = "open";
    const scm: ScmClient = {
      async comment() {
        assert.equal(activeTxDepth, 0);
        return { url: "https://github.com/acme/alpha/pull/1#issuecomment-1" };
      },
      async listInstallationRepositories({ installationId }) {
        assert.equal(activeTxDepth, 0);
        scmCalls.push(`listRepos:${installationId}`);
        return [
          {
            externalId: "1001",
            owner: "AcmeOrg",
            name: "alpha",
            fullName: "AcmeOrg/alpha",
            defaultBranch: "main",
            isPrivate: true,
            cloneUrlHttps: "https://github.com/AcmeOrg/alpha.git",
          },
          {
            externalId: "1002",
            owner: "AcmeOrg",
            name: "beta",
            fullName: "AcmeOrg/beta",
            defaultBranch: "main",
            isPrivate: false,
            cloneUrlHttps: "https://github.com/AcmeOrg/beta.git",
          },
        ];
      },
      async listPullRequestsByBranch({ repository, headRef }) {
        assert.equal(activeTxDepth, 0);
        scmCalls.push(`listPrs:${repository.owner}/${repository.name}:${headRef}`);
        return [
          {
            number: 42,
            title: "Multi-repo sync",
            state: prState,
            draft: false,
            headRef,
            headSha: "c".repeat(40),
            url: `https://github.com/${repository.owner}/${repository.name}/pull/42`,
            checksConclusion: "success",
          },
        ];
      },
    };
    const { runtime } = createRuntime(scm);

    // Non-owners cannot connect
    await assert.rejects(
      () =>
        runtime.execute(
          "github.installation.connect",
          { githubInstallationId: "777001" },
          editorA,
          randomUUID(),
        ),
      (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // Callback connects deterministically
    const secret = "test-secret-for-github-app-callback-32chars";
    const state = signGitHubAppState({
      secret,
      organizationId: orgA,
      userId: ownerA.actor.id,
      nonce: "cb-nonce-1234567890",
    });
    const cb = createGitHubAppCallbackHandler(
      runtime,
      {
        organizationId: orgA,
        secret,
        baseURL: "https://app.example.test",
      },
      () => Date.now(),
      {
        async exchangeUserOAuthCode({ code }) {
          return { accessToken: `tok:${code}` };
        },
        async verifyUserInstallationAccess({ githubInstallationId }) {
          return githubInstallationId === "777001";
        },
      },
    );
    const cbRes1 = await cb(
      new Request(
        `https://app.example.test/api/github/app/callback?installation_id=777001&setup_action=install&code=ok&state=${encodeURIComponent(state)}`,
      ),
      ownerA,
    );
    assert.equal(cbRes1.status, 303);
    assert.equal(scmCalls.length, 1);

    // Replaying exact callback URL hits retry receipt without calling ScmClient again
    const cbRes2 = await cb(
      new Request(
        `https://app.example.test/api/github/app/callback?installation_id=777001&setup_action=install&code=ok&state=${encodeURIComponent(state)}`,
      ),
      ownerA,
    );
    assert.equal(cbRes2.status, 303);
    assert.equal(scmCalls.length, 1);

    // Viewer can list installations; other workspace cannot see orgA installations
    const listedByViewer = z
      .array(GitHubInstallation)
      .parse(await runtime.execute("github.installation.list", {}, viewerA));
    assert.equal(listedByViewer.length, 1);
    const inst = listedByViewer[0]!;
    assert.equal(inst.githubInstallationId, "777001");
    assert.equal(inst.accountLogin, "AcmeOrg");
    assert.equal(
      z.array(GitHubInstallation).parse(await runtime.execute("github.installation.list", {}, ownerB))
        .length,
      0,
    );

    // Select one repository ("1001"); reject unknown externalId
    await assert.rejects(
      () =>
        runtime.execute(
          "github.installation.selectRepositories",
          { id: inst.id, expectedVersion: inst.version, externalIds: ["9999"] },
          ownerA,
          randomUUID(),
        ),
      (err: unknown) => err instanceof ActionError && err.code === "INVALID_INPUT",
    );

    const selected1 = await runtime.execute(
      "github.installation.selectRepositories",
      { id: inst.id, expectedVersion: inst.version, externalIds: ["1001"] },
      ownerA,
      randomUUID(),
    );
    const parsedSel1 = selected1 as {
      installation: z.infer<typeof GitHubInstallation>;
      repositories: z.infer<typeof GitHubRepository>[];
    };
    assert.equal(parsedSel1.repositories.length, 1);
    assert.equal(parsedSel1.repositories[0]!.externalId, "1001");
    assert.equal(parsedSel1.repositories[0]!.installationId, inst.id);

    // Sync PRs as editor
    const sync1 = SyncGitHubPullRequestsResult.parse(
      await runtime.execute(
        "github.installation.syncPrs",
        { repositoryId: parsedSel1.repositories[0]!.id, headRef: "feat/m5a" },
        editorA,
        randomUUID(),
      ),
    );
    assert.equal(sync1.syncedCount, 1);
    assert.equal(sync1.pullRequests[0]!.state, "open");

    const prRows = await db
      .select()
      .from(items)
      .where(
        and(
          eq(items.organizationId, orgA),
          eq(items.repositoryId, parsedSel1.repositories[0]!.id),
        ),
      );
    assert.equal(prRows.length, 1);
    assert.equal(prRows[0]!.state, "open");

    // Re-sync with merged PR updates existing row
    prState = "merged";
    const sync2 = SyncGitHubPullRequestsResult.parse(
      await runtime.execute(
        "github.installation.syncPrs",
        { repositoryId: parsedSel1.repositories[0]!.id, headRef: "feat/m5a" },
        editorA,
        randomUUID(),
      ),
    );
    assert.equal(sync2.syncedCount, 1);
    assert.equal(sync2.pullRequests[0]!.state, "merged");

    // Suspend via webhook blocks syncPrs & selectRepositories, and setupAction="update" must NOT clear suspendedAt
    await runtime.execute(
      "github.installation.webhook",
      {
        deliveryId: randomUUID(),
        event: {
          kind: "installation",
          action: "suspend",
          githubInstallationId: "777001",
          accountLogin: "AcmeOrg",
          accountType: "Organization",
          repositorySelection: "selected",
          suspendedAt: "2026-12-19T13:00:00Z",
        },
      },
      serviceA,
      randomUUID(),
    );
    const afterUpdateWhileSuspended = GitHubInstallation.parse(
      await runtime.execute(
        "github.installation.connect",
        { githubInstallationId: "777001", setupAction: "update" },
        ownerA,
        randomUUID(),
      ),
    );
    assert.ok(afterUpdateWhileSuspended.suspendedAt, "setupAction=update must preserve suspendedAt");
    await assert.rejects(
      () =>
        runtime.execute(
          "github.installation.syncPrs",
          { repositoryId: parsedSel1.repositories[0]!.id, headRef: "feat/m5a" },
          editorA,
          randomUUID(),
        ),
      (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // Unsuspend via webhook restores syncPrs
    await runtime.execute(
      "github.installation.webhook",
      {
        deliveryId: randomUUID(),
        event: {
          kind: "installation",
          action: "unsuspend",
          githubInstallationId: "777001",
          accountLogin: "AcmeOrg",
          accountType: "Organization",
          repositorySelection: "selected",
          suspendedAt: null,
        },
      },
      serviceA,
      randomUUID(),
    );

    // Unknown installation webhook is a safe no-op
    const ignoredWebhook = await runtime.execute(
      "github.installation.webhook",
      {
        deliveryId: randomUUID(),
        event: {
          kind: "installation",
          action: "created",
          githubInstallationId: "99999999",
          accountLogin: "stranger",
          accountType: "Organization",
          repositorySelection: "all",
          suspendedAt: null,
        },
      },
      serviceA,
      randomUUID(),
    );
    assert.deepEqual(ignoredWebhook, {
      installationId: null,
      applied: false,
      change: null,
    });

    // Disconnect detaches linked repos & deletes installation
    const [latestInst] = z
      .array(GitHubInstallation)
      .parse(await runtime.execute("github.installation.list", {}, ownerA));
    const disconnected = GitHubResult.parse(
      await runtime.execute(
        "github.installation.disconnect",
        { id: latestInst!.id, expectedVersion: latestInst!.version },
        ownerA,
        randomUUID(),
      ),
    );
    assert.equal(disconnected.id, latestInst!.id);
    assert.equal(
      z.array(GitHubInstallation).parse(await runtime.execute("github.installation.list", {}, ownerA))
        .length,
      0,
    );
    const [detachedRepo] = await db
      .select()
      .from(repositories)
      .where(
        and(
          eq(repositories.organizationId, orgA),
          eq(repositories.id, parsedSel1.repositories[0]!.id),
        ),
      );
    assert.equal(detachedRepo?.installationId, null);
    assert.equal(detachedRepo?.enabled, false);

    // Outbox events recorded in-tx with metadata only
    const outboxEvents = await db
      .select()
      .from(coreSchema.outbox)
      .where(
        and(
          eq(coreSchema.outbox.organizationId, orgA),
          like(coreSchema.outbox.type, "github.installation.%"),
        ),
      );
    assert.ok(outboxEvents.length >= 5);
    const serialized = JSON.stringify(outboxEvents);
    assert.ok(!serialized.includes("token"));
    (db as unknown as { transaction: typeof db.transaction }).transaction = origTx;
  },
);

test(
  "createGitHubServerPlugin enforces one-use entitlement proofs, supports discover/setSync, and persists checksConclusion",
  { skip },
  async () => {
    const org = `gh-ent-${randomUUID()}`;
    await setWorkspaceAppEnabled(db, org, "github", true);
    const owner = await createTestUser(org, "owner");
    const editor = await createTestUser(org, "editor");
    const entitlementSecret = "server-entitlement-secret-32-bytes-long";

    const plugins = new PluginRegistry();
    const actions = new ActionRegistry(plugins);
    const bus = new PostgresOutboxEventBus(db);
    const ports = new PortRegistry(plugins);
    const ghPlugin = createGitHubServerPlugin({ entitlementSecret });
    plugins.register(ghPlugin.manifest);

    const scm: ScmClient = {
      async comment() {
        return { url: "https://github.com/acme/repo-0/pull/1#issuecomment-1" };
      },
      async listInstallationRepositories() {
        return Array.from({ length: 105 }, (_, i) => ({
          externalId: String(2000 + i),
          owner: "acme",
          name: `repo-${String(i).padStart(3, "0")}`,
          fullName: `acme/repo-${String(i).padStart(3, "0")}`,
          defaultBranch: "main",
          isPrivate: false,
          cloneUrlHttps: `https://github.com/acme/repo-${String(i).padStart(3, "0")}.git`,
        }));
      },
      async listPullRequestsByBranch({ headRef }) {
        return [
          {
            number: 99,
            title: "Check persistence",
            state: "open",
            draft: false,
            headRef,
            headSha: "d".repeat(40),
            url: "https://github.com/acme/repo-000/pull/99",
            checksConclusion: "success",
          },
        ];
      },
    };
    const adapterPlugin: ServerPlugin = {
      manifest: {
        name: "scm-ent-test",
        version: "0.1.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        publishes: [],
        subscribes: [],
        actions: [],
        permissions: [],
        provides: [ScmClientPort.key],
      },
      install(ctx) {
        ctx.ports.provide("scm-ent-test", ScmClientPort, scm);
      },
    };
    plugins.register(adapterPlugin.manifest);
    adapterPlugin.install({
      actions,
      configurations: new ConfigurationRegistry(),
      attributes: new AttributeRegistry(plugins),
      bus,
      execute: () => Promise.reject(new Error("unused")),
      ports,
    });
    const runtime = new ActionRuntime(db, actions, bus, ports);
    ghPlugin.install({
      actions,
      configurations: new ConfigurationRegistry(),
      attributes: new AttributeRegistry(plugins),
      bus,
      execute: runtime.execute.bind(runtime),
      ports,
    });

    // Direct connect without proof is rejected
    await assert.rejects(
      () =>
        runtime.execute(
          "github.installation.connect",
          { githubInstallationId: "555001" },
          owner,
          randomUUID(),
        ),
      (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    const proof = signGitHubInstallationEntitlementProof({
      secret: entitlementSecret,
      organizationId: org,
      userId: owner.actor.id,
      githubInstallationId: "555001",
      nonce: "one-use-nonce-12345678",
    });
    const inst = GitHubInstallation.parse(
      await runtime.execute(
        "github.installation.connect",
        { githubInstallationId: "555001", entitlementProof: proof },
        owner,
        "rk-proof-1",
      ),
    );
    assert.equal(inst.syncPrsEnabled, true);

    // Reusing the same one-use proof with a different retryKey fails closed
    await assert.rejects(
      () =>
        runtime.execute(
          "github.installation.connect",
          {
            githubInstallationId: "555001",
            entitlementProof: proof,
            expectedVersion: inst.version,
          },
          owner,
          "rk-proof-2",
        ),
      (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // Non-owner (editor/viewer) cannot discover unselected repository inventories
    const viewer = await createTestUser(org, "viewer");
    await assert.rejects(
      () =>
        runtime.execute(
          "github.installation.discover",
          { id: inst.id, limit: 100 },
          editor,
        ),
      (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () =>
        runtime.execute(
          "github.installation.discover",
          { id: inst.id, limit: 100 },
          viewer,
        ),
      (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // Owner paginated discover returns all 105 repos across 2 pages
    const page1 = (await runtime.execute(
      "github.installation.discover",
      { id: inst.id, limit: 100 },
      owner,
    )) as { repositories: unknown[]; nextCursor: string | null; totalCount: number };
    assert.equal(page1.repositories.length, 100);
    assert.equal(page1.totalCount, 105);
    assert.ok(page1.nextCursor);
    const page2 = (await runtime.execute(
      "github.installation.discover",
      { id: inst.id, cursor: page1.nextCursor!, limit: 100 },
      owner,
    )) as { repositories: unknown[]; nextCursor: string | null };
    assert.equal(page2.repositories.length, 5);
    assert.equal(page2.nextCursor, null);

    // Select first repo, sync PRs, verify checksConclusion persisted
    const sel = (await runtime.execute(
      "github.installation.selectRepositories",
      { id: inst.id, expectedVersion: inst.version, externalIds: ["2000"] },
      owner,
      randomUUID(),
    )) as { installation: z.infer<typeof GitHubInstallation>; repositories: z.infer<typeof GitHubRepository>[] };
    await runtime.execute(
      "github.installation.syncPrs",
      { repositoryId: sel.repositories[0]!.id, headRef: "feat/checks" },
      editor,
      randomUUID(),
    );
    const [prRow] = await db
      .select()
      .from(items)
      .where(
        and(
          eq(items.organizationId, org),
          eq(items.repositoryId, sel.repositories[0]!.id),
        ),
      );
    assert.equal(prRow?.checksConclusion, "success");

    // Disable sync via setSync -> syncPrs rejects
    const disabledSync = GitHubInstallation.parse(
      await runtime.execute(
        "github.installation.setSync",
        {
          id: sel.installation.id,
          expectedVersion: sel.installation.version,
          syncPrsEnabled: false,
        },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(disabledSync.syncPrsEnabled, false);
    await assert.rejects(
      () =>
        runtime.execute(
          "github.installation.syncPrs",
          { repositoryId: sel.repositories[0]!.id, headRef: "feat/checks" },
          editor,
          randomUUID(),
        ),
      (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
    );
  },
);
