import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  GitHubClientPort,
  OAuthBrokerPort,
  PLUGIN_API_VERSION,
  PaymentsProviderPort,
  ScmClientPort,
  WorkspaceConnectionView,
  type OAuthBroker,
  type PaymentsProvider,
  type ScmClient,
} from "@owneverything/contracts";
import { z } from "zod";
import {
  ActionError,
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  ConfigurationRegistry,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
  createDb,
  createDirectOAuthBroker,
  createNangoOAuthBroker,
  migrateCore,
  nangoOAuthBrokerPlugin,
  readConnectionSecrets,
  refreshConnectionToken,
  type Db,
  type Principal,
} from "../index.ts";
import { setMembership } from "../auth/admin.ts";
import { user } from "../auth/schema.ts";
import { workspacePlugin } from "./plugin.ts";

test("domain-shaped ports register and resolve cleanly", async () => {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "scm-adapter",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    provides: [ScmClientPort.key, GitHubClientPort.key],
  });
  plugins.register({
    name: "payments-adapter",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    provides: [PaymentsProviderPort.key],
  });
  const ports = new PortRegistry(plugins);

  const scm: ScmClient = {
    async comment() {
      return { url: "https://example.test/pr/1#comment-1" };
    },
  };
  const payments: PaymentsProvider = {
    async getCustomer() {
      return null;
    },
    async listInvoices() {
      return [];
    },
    async createPaymentLink() {
      return { id: "pl_1", url: "https://pay.example.test/pl_1" };
    },
  };

  ports.provide("scm-adapter", ScmClientPort, scm);
  ports.provide("scm-adapter", GitHubClientPort, scm);
  ports.provide("payments-adapter", PaymentsProviderPort, payments);

  assert.equal(
    (
      await ports.get(ScmClientPort)!.comment({
        organizationId: "org-1",
        repository: { owner: "acme", name: "app" },
        number: 1,
        body: "Hello",
        idempotencyKey: "k1",
      })
    ).url,
    "https://example.test/pr/1#comment-1",
  );
  assert.equal(
    (
      await ports.get(PaymentsProviderPort)!.createPaymentLink({
        organizationId: "org-1",
        amountMinor: 5000,
        currency: "USD",
        description: "Pro plan",
        idempotencyKey: "k2",
      })
    ).id,
    "pl_1",
  );
});

test("direct OAuth broker handles authorize, exchange, refresh, revoke, and scrubs errors", async () => {
  const calls: Array<{ url: string; method: string; body: string }> = [];
  const broker = createDirectOAuthBroker(
    {
      google: {
        authorizationUrl: "https://accounts.example.test/oauth/authorize",
        tokenUrl: "https://oauth.example.test/token",
        revocationUrl: "https://oauth.example.test/revoke",
        clientId: "cid_123",
        clientSecret: "super-secret-client-secret",
        extraAuthParams: { access_type: "offline", prompt: "consent" },
        allowLoopbackHttp: true,
        allowPrivateNetwork: true,
      },
    },
    {
      fetch: async (input, init) => {
        const url = String(input);
        const body = String(init?.body ?? "");
        calls.push({ url, method: init?.method ?? "GET", body });
        if (url.endsWith("/token")) {
          const params = new URLSearchParams(body);
          if (params.get("code") === "bad-code") {
            return new Response(
              "invalid grant for client_secret=super-secret-client-secret and code=bad-code",
              { status: 400 },
            );
          }
          if (params.get("grant_type") === "authorization_code") {
            return Response.json({
              access_token: "acc_initial",
              refresh_token: "ref_1",
              expires_in: 3600,
              scope: "email profile",
            });
          }
          return Response.json({
            access_token: "acc_refreshed",
            refresh_token: "ref_2",
            expires_in: 1800,
          });
        }
        if (url.endsWith("/revoke")) {
          return new Response(null, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
      resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
    },
  );

  assert.equal(broker.id, "direct");
  const auth = await broker.startAuthorization({
    organizationId: "org-1",
    connectionId: "conn-1",
    provider: "google",
    scopes: ["email", "profile"],
    redirectUri: "https://app.example.test/callback",
    state: "state_xyz",
  });
  const authUrl = new URL(auth.authorizationUrl);
  assert.equal(authUrl.searchParams.get("client_id"), "cid_123");
  assert.equal(authUrl.searchParams.get("state"), "state_xyz");
  assert.equal(authUrl.searchParams.get("access_type"), "offline");
  assert.equal(authUrl.searchParams.get("scope"), "email profile");

  const exchanged = await broker.exchangeCode({
    organizationId: "org-1",
    connectionId: "conn-1",
    provider: "google",
    code: "good-code",
    redirectUri: "https://app.example.test/callback",
  });
  assert.equal(exchanged.accessToken, "acc_initial");
  assert.equal(exchanged.refreshToken, "ref_1");
  assert.deepEqual(exchanged.scopes, ["email", "profile"]);

  await assert.rejects(
    broker.exchangeCode({
      organizationId: "org-1",
      connectionId: "conn-1",
      provider: "google",
      code: "bad-code",
      redirectUri: "https://app.example.test/callback",
    }),
    (err: unknown) =>
      err instanceof Error &&
      !err.message.includes("super-secret-client-secret") &&
      !err.message.includes("bad-code"),
  );

  const refreshed = await broker.getAccessToken({
    organizationId: "org-1",
    connectionId: "conn-1",
    provider: "google",
    refreshToken: "ref_1",
  });
  assert.equal(refreshed.accessToken, "acc_refreshed");
  assert.equal(refreshed.refreshToken, "ref_2");

  await broker.revoke?.({
    organizationId: "org-1",
    connectionId: "conn-1",
    provider: "google",
    refreshToken: "ref_2",
  });
  assert.equal(calls.at(-1)?.url, "https://oauth.example.test/revoke");
});

test("Nango OAuth broker handles connect session, lookup, force_refresh, revoke, and plugin gating", async () => {
  const seen: Array<{ url: string; method: string; auth: string | null }> = [];
  const broker = createNangoOAuthBroker(
    {
      baseUrl: "http://127.0.0.1:3003",
      secretKey: "nango_secret_key_value",
      allowLoopbackHttp: true,
      allowPrivateNetwork: true,
    },
    async (input, init) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get("authorization");
      seen.push({ url, method: init?.method ?? "GET", auth });

      if (url.endsWith("/connect/sessions")) {
        return Response.json({
          data: {
            token: "sess_tok_1",
            connect_link: "https://connect.nango.example/session?token=sess_tok_1",
          },
        });
      }
      if (url.includes("/connection/bad-conn")) {
        return new Response("failed with nango_secret_key_value", { status: 500 });
      }
      if (url.includes("/connection/") && (init?.method ?? "GET") === "GET") {
        return Response.json({
          connection_id: "nango_conn_42",
          provider_config_key: "slack",
          end_user: { id: "user-1", display_name: "Workspace Slack" },
          credentials: {
            type: "OAUTH2",
            access_token: "xoxb-nango-access-token",
            refresh_token: "xoxr-nango-refresh-token",
            expires_at: "2027-01-01T00:00:00.000Z",
            raw: { scope: "channels:read chat:write" },
          },
        });
      }
      if (url.includes("/connection/") && init?.method === "DELETE") {
        return new Response(null, { status: 404 });
      }
      return new Response("unexpected", { status: 404 });
    },
  );

  assert.equal(broker.id, "nango");
  const auth = await broker.startAuthorization({
    organizationId: "org-1",
    connectionId: "conn-1",
    provider: "slack",
    scopes: ["channels:read"],
    redirectUri: "https://app.example.test/cb",
    state: "s1",
    ownerUserId: "user-1",
  });
  assert.equal(
    auth.authorizationUrl,
    "https://connect.nango.example/session?token=sess_tok_1",
  );

  const exchanged = await broker.exchangeCode({
    organizationId: "org-1",
    connectionId: "conn-1",
    provider: "slack",
    code: "ignored-by-nango",
    redirectUri: "https://app.example.test/cb",
  });
  assert.equal(exchanged.accessToken, "xoxb-nango-access-token");
  assert.equal(exchanged.brokerConnectionId, "nango_conn_42");
  assert.equal(exchanged.externalAccountLabel, "Workspace Slack");
  assert.deepEqual(exchanged.scopes, ["channels:read", "chat:write"]);

  const refreshed = await broker.getAccessToken({
    organizationId: "org-1",
    connectionId: "conn-1",
    provider: "slack",
    brokerConnectionId: "nango_conn_42",
  });
  assert.equal(refreshed.accessToken, "xoxb-nango-access-token");
  assert.ok(
    seen.some(
      (s) =>
        s.url.includes("force_refresh=true") &&
        s.auth === "Bearer nango_secret_key_value",
    ),
  );

  await broker.revoke?.({
    organizationId: "org-1",
    connectionId: "conn-1",
    provider: "slack",
    brokerConnectionId: "nango_conn_42",
  });

  await assert.rejects(
    broker.getAccessToken({
      organizationId: "org-1",
      connectionId: "bad-conn",
      provider: "slack",
    }),
    (err: unknown) =>
      err instanceof Error && !err.message.includes("nango_secret_key_value"),
  );

  const unconfigured = nangoOAuthBrokerPlugin();
  const pluginsUnconf = new PluginRegistry();
  pluginsUnconf.register(unconfigured.manifest);
  const portsUnconf = new PortRegistry(pluginsUnconf);
  await unconfigured.install({
    configurations: new ConfigurationRegistry(),
    actions: new ActionRegistry(pluginsUnconf),
    attributes: new AttributeRegistry(pluginsUnconf),
    bus: new InMemoryEventBus(),
    execute: () => Promise.reject(new Error("unused")),
    ports: portsUnconf,
  });
  assert.equal(portsUnconf.get(OAuthBrokerPort), undefined);

  const configured = nangoOAuthBrokerPlugin({
    baseUrl: "https://nango.example.com",
    secretKey: "sec_123",
  });
  const pluginsConf = new PluginRegistry();
  pluginsConf.register(configured.manifest);
  const portsConf = new PortRegistry(pluginsConf);
  await configured.install({
    configurations: new ConfigurationRegistry(),
    actions: new ActionRegistry(pluginsConf),
    attributes: new AttributeRegistry(pluginsConf),
    bus: new InMemoryEventBus(),
    execute: () => Promise.reject(new Error("unused")),
    ports: portsConf,
  });
  assert.equal(portsConf.get(OAuthBrokerPort)?.id, "nango");
});

const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";
let db: Db;
let close: (() => Promise<void>) | undefined;
let prevConnKey: string | undefined;

before(async () => {
  if (!url) return;
  prevConnKey = process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"];
  process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"] =
    randomBytes(32).toString("base64");
  ({ db, close } = createDb(url));
  await migrateCore(db);
});

after(async () => {
  if (prevConnKey === undefined) {
    delete process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"];
  } else {
    process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"] = prevConnKey;
  }
  await close?.();
});

async function createMember(
  organizationId: string,
  role: "owner" | "editor" | "viewer",
) {
  const id = randomUUID();
  const now = new Date();
  await db.insert(user).values({
    id,
    name: `Member ${role}`,
    email: `${id}@example.test`,
    createdAt: now,
    updatedAt: now,
  });
  await setMembership(db, organizationId, id, role);
  return id;
}

function runtimeWithBus() {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const bus = new InMemoryEventBus();
  plugins.register(workspacePlugin.manifest);
  workspacePlugin.install({
    configurations: new ConfigurationRegistry(),
    actions,
    attributes: new AttributeRegistry(plugins),
    bus,
    execute: () => Promise.reject(new Error("unused")),
    ports: new PortRegistry(plugins),
  });
  return { runtime: new ActionRuntime(db, actions, bus), bus };
}

test(
  "workspace connections enforce member privacy, partial patches, and secret erasure",
  { skip },
  async () => {
    const { runtime } = runtimeWithBus();
    const org = `conn-org-${randomUUID()}`;
    const owner = await createMember(org, "owner");
    const editor = await createMember(org, "editor");
    const otherEditor = await createMember(org, "editor");
    const viewer = await createMember(org, "viewer");

    const asUser = (
      id: string,
      permissions: string[] = ["connection:read", "connection:manage"],
    ): Principal => ({
      organizationId: org,
      actor: { kind: "user", id },
      permissions,
    });

    const wsConn = WorkspaceConnectionView.parse(
      await runtime.execute(
        "workspace.connection.create",
        {
          domain: "payments",
          provider: "stripe",
          label: "Production Stripe",
          kind: "api_key",
          scope: "workspace",
          metadata: { mode: "live", region: "us" },
          secrets: { apiKey: "sk_live_abc", webhookSecret: "whsec_xyz" },
        },
        asUser(owner),
        randomUUID(),
      ),
    );
    assert.deepEqual(wsConn.secretKeys, ["apiKey", "webhookSecret"]);
    assert.equal(wsConn.ownerUserId, null);

    await assert.rejects(
      runtime.execute(
        "workspace.connection.create",
        {
          domain: "payments",
          provider: "stripe",
          label: "Editor Workspace Attempt",
          kind: "api_key",
          scope: "workspace",
        },
        asUser(editor),
        randomUUID(),
      ),
      (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    const memberConn = WorkspaceConnectionView.parse(
      await runtime.execute(
        "workspace.connection.create",
        {
          domain: "inbox",
          provider: "gmail",
          label: "Editor Gmail",
          kind: "oauth2",
          scope: "member",
          secrets: { accessToken: "acc_1", refreshToken: "ref_1" },
        },
        asUser(editor),
        randomUUID(),
      ),
    );
    assert.equal(memberConn.ownerUserId, editor);

    const ownerVisible = z
      .array(WorkspaceConnectionView)
      .parse(await runtime.execute("workspace.connection.list", {}, asUser(owner)));
    assert.deepEqual(
      ownerVisible.map((c) => c.id),
      [wsConn.id],
    );

    const editorVisible = z
      .array(WorkspaceConnectionView)
      .parse(await runtime.execute("workspace.connection.list", {}, asUser(editor)));
    assert.deepEqual(
      editorVisible.map((c) => c.id),
      [memberConn.id],
    );

    await assert.rejects(
      runtime.execute(
        "workspace.connection.get",
        { id: memberConn.id },
        asUser(owner),
      ),
      (err: unknown) => err instanceof ActionError && err.code === "NOT_FOUND",
    );

    await assert.rejects(
      runtime.execute(
        "workspace.connection.get",
        { id: memberConn.id },
        asUser(otherEditor),
      ),
      (err: unknown) => err instanceof ActionError && err.code === "NOT_FOUND",
    );

    await assert.rejects(
      runtime.execute(
        "workspace.connection.create",
        {
          domain: "inbox",
          provider: "gmail",
          label: "Viewer Blocked",
          kind: "oauth2",
          scope: "member",
        },
        asUser(viewer, ["connection:read"]),
        randomUUID(),
      ),
      (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // Metadata-only update preserves existing encrypted secrets & AAD validity
    const renamed = WorkspaceConnectionView.parse(
      await runtime.execute(
        "workspace.connection.update",
        {
          id: wsConn.id,
          expectedVersion: wsConn.version,
          label: "Stripe Primary",
          metadata: { region: "eu" },
        },
        asUser(owner),
        randomUUID(),
      ),
    );
    assert.equal(renamed.label, "Stripe Primary");
    assert.deepEqual(renamed.metadata, { mode: "live", region: "eu" });
    assert.deepEqual(await readConnectionSecrets(db, org, wsConn.id), {
      apiKey: "sk_live_abc",
      webhookSecret: "whsec_xyz",
    });

    // Secret merge + null deletion
    const rotated = WorkspaceConnectionView.parse(
      await runtime.execute(
        "workspace.connection.update",
        {
          id: wsConn.id,
          expectedVersion: renamed.version,
          secrets: { webhookSecret: null, signingKey: "sig_999" },
        },
        asUser(owner),
        randomUUID(),
      ),
    );
    assert.deepEqual(rotated.secretKeys, ["apiKey", "signingKey"]);
    assert.deepEqual(await readConnectionSecrets(db, org, wsConn.id), {
      apiKey: "sk_live_abc",
      signingKey: "sig_999",
    });

    // Optimistic concurrency rejection
    await assert.rejects(
      runtime.execute(
        "workspace.connection.update",
        { id: wsConn.id, expectedVersion: renamed.version, label: "Stale" },
        asUser(owner),
        randomUUID(),
      ),
      (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Disconnect erases ciphertext and marks revoked
    const disconnected = WorkspaceConnectionView.parse(
      await runtime.execute(
        "workspace.connection.disconnect",
        { id: wsConn.id, expectedVersion: rotated.version },
        asUser(owner),
        randomUUID(),
      ),
    );
    assert.equal(disconnected.status, "revoked");
    assert.deepEqual(disconnected.secretKeys, []);
    assert.equal(await readConnectionSecrets(db, org, wsConn.id), null);
  },
);

test(
  "refreshConnectionToken uses fast path, lease contention, rotation, and error scrubbing",
  { skip },
  async () => {
    const { runtime } = runtimeWithBus();
    const org = `refresh-org-${randomUUID()}`;
    const owner = await createMember(org, "owner");
    const principal: Principal = {
      organizationId: org,
      actor: { kind: "user", id: owner },
      permissions: ["connection:read", "connection:manage"],
    };

    const freshConn = WorkspaceConnectionView.parse(
      await runtime.execute(
        "workspace.connection.create",
        {
          domain: "calendar",
          provider: "google",
          label: "Fresh Google",
          kind: "oauth2",
          scope: "workspace",
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          secrets: { accessToken: "tok_fresh", refreshToken: "ref_0" },
        },
        principal,
        randomUUID(),
      ),
    );

    let brokerCalls = 0;
    const broker: OAuthBroker = {
      id: "test-broker",
      async startAuthorization() {
        return { authorizationUrl: "https://example.test/auth" };
      },
      async exchangeCode() {
        throw new Error("unused");
      },
      async getAccessToken(input) {
        brokerCalls += 1;
        await new Promise((r) => setTimeout(r, 80));
        if (input.refreshToken === "bad-refresh-secret") {
          throw new Error("invalid_grant for bad-refresh-secret");
        }
        return {
          accessToken: "tok_rotated",
          refreshToken: "ref_rotated",
          expiresAt: new Date(Date.now() + 7200_000).toISOString(),
        };
      },
    };

    const fastResult = await refreshConnectionToken({
      db,
      organizationId: org,
      connectionId: freshConn.id,
      broker,
    });
    assert.equal(fastResult.accessToken, "tok_fresh");
    assert.equal(fastResult.refreshed, false);
    assert.equal(brokerCalls, 0);

    const expiringConn = WorkspaceConnectionView.parse(
      await runtime.execute(
        "workspace.connection.create",
        {
          domain: "calendar",
          provider: "microsoft",
          label: "Expiring M365",
          kind: "oauth2",
          scope: "workspace",
          expiresAt: new Date(Date.now() - 10_000).toISOString(),
          secrets: { accessToken: "tok_old", refreshToken: "ref_old" },
        },
        principal,
        randomUUID(),
      ),
    );

    const [first, second] = await Promise.all([
      refreshConnectionToken({
        db,
        organizationId: org,
        connectionId: expiringConn.id,
        broker,
      }),
      refreshConnectionToken({
        db,
        organizationId: org,
        connectionId: expiringConn.id,
        broker,
      }),
    ]);

    assert.equal(brokerCalls, 1);
    assert.equal(first.accessToken, "tok_rotated");
    assert.equal(second.accessToken, "tok_rotated");
    assert.equal([first.refreshed, second.refreshed].filter(Boolean).length, 1);
    assert.deepEqual(await readConnectionSecrets(db, org, expiringConn.id), {
      accessToken: "tok_rotated",
      refreshToken: "ref_rotated",
    });

    const failingConn = WorkspaceConnectionView.parse(
      await runtime.execute(
        "workspace.connection.create",
        {
          domain: "calendar",
          provider: "microsoft",
          label: "Failing M365",
          kind: "oauth2",
          scope: "workspace",
          expiresAt: new Date(Date.now() - 10_000).toISOString(),
          secrets: {
            accessToken: "tok_expired",
            refreshToken: "bad-refresh-secret",
          },
        },
        principal,
        randomUUID(),
      ),
    );

    await assert.rejects(
      refreshConnectionToken({
        db,
        organizationId: org,
        connectionId: failingConn.id,
        broker,
      }),
      /invalid_grant/,
    );

    const errored = WorkspaceConnectionView.parse(
      await runtime.execute(
        "workspace.connection.get",
        { id: failingConn.id },
        principal,
      ),
    );
    assert.equal(errored.status, "error");
    assert.ok(errored.lastError);
    assert.ok(!errored.lastError.includes("bad-refresh-secret"));
    assert.ok(errored.lastError.includes("[REDACTED]"));
  },
);
