import assert from "node:assert/strict";
import { hkdfSync, randomBytes, randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import {
  EmailOutboundPort,
  ExternalAppView,
  OAuthBrokerPort,
  WorkspaceConnectionView,
  type EmailOutbound,
  type OutboundEmail,
} from "@owneverything/contracts";
import {
  ActionError,
  assertSendBarrierCleared,
  createNangoOAuthBroker,
  openSecret,
  parseEncryptionKey,
  readAppSecrets,
  readConnectionSecrets,
  refreshConnectionToken,
  resetSendBarrierCacheForTests,
  sealSecret,
  sealSecretRecord,
  signTimestampedHmac,
  signUnsubscribeToken,
  verifyUnsubscribeToken,
} from "@owneverything/core";
import { createAuth, readAuthConfig } from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import { remapOrganizationAndReencryptSecrets } from "@owneverything/host/cli";
import {
  handleSuppressionReconcile,
  type Workspace,
} from "@owneverything/host/server";
import {
  credentialKey as inboxCredentialKey,
  openCredential as openInboxCredential,
} from "@owneverything/mod-inbox/credentials";
import { runInboxOnce } from "@owneverything/mod-inbox/worker";
import { storedSourceSecrets } from "@owneverything/mod-ops/server";
import { runSupportEmailOnce } from "@owneverything/mod-support/email-worker";
import {
  call,
  createMember,
  enableApps,
  skipWithoutDatabase,
} from "@owneverything/testing";
import {
  createDefaultPlugins,
  createPlatform,
  resolveInboxEncryptionKey,
  resolveOAuthBrokerConfig,
} from "./platform.ts";
import { rolePermissions } from "./role-permissions.ts";

const databaseUrl = process.env["DATABASE_URL"];
let schemaMigrated = false;

async function ensureSchemaMigrated(platform: ReturnType<typeof createPlatform>) {
  if (!schemaMigrated) {
    await platform.migrate();
    schemaMigrated = true;
  }
}

function randomB64Key(): string {
  return randomBytes(32).toString("base64");
}

function hkdfKey(ikm: Buffer | string, info: string): Buffer {
  const buf = typeof ikm === "string" ? Buffer.from(ikm, "utf8") : ikm;
  return Buffer.from(
    hkdfSync("sha256", buf, Buffer.alloc(0), Buffer.from(info, "utf8"), 32),
  );
}

async function withEnvOverrides<T>(
  overrides: Readonly<Record<string, string | undefined>>,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, prev] of previous.entries()) {
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? (JSON.parse(text) as unknown) : null;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function extractCookies(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

test("resolveOAuthBrokerConfig prioritizes OWNEVERYTHING_OAUTH_BROKER_* over legacy Nango env vars without cross-pairing", () => {
  assert.equal(resolveOAuthBrokerConfig({}), undefined);
  assert.equal(
    resolveOAuthBrokerConfig({
      OWNEVERYTHING_OAUTH_BROKER_URL: "https://control.example.test/oauth-broker",
    }),
    undefined,
  );
  assert.equal(
    resolveOAuthBrokerConfig({
      OWNEVERYTHING_OAUTH_BROKER_URL: "https://control.example.test/oauth-broker",
      OWNEVERYTHING_NANGO_SECRET_KEY: "legacy_nango_key_must_not_cross_pair",
    }),
    undefined,
  );
  assert.equal(
    resolveOAuthBrokerConfig({
      OWNEVERYTHING_OAUTH_BROKER_TOKEN: "oec_broker_tok_123",
      OWNEVERYTHING_NANGO_URL: "https://nango.example.test",
    }),
    undefined,
  );

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    assert.equal(
      resolveOAuthBrokerConfig({
        OWNEVERYTHING_OAUTH_BROKER_URL: "http://public.example.test/oauth-broker",
        OWNEVERYTHING_OAUTH_BROKER_TOKEN: "oec_broker_tok_123",
      }),
      undefined,
    );
    assert.equal(
      resolveOAuthBrokerConfig({
        OWNEVERYTHING_OAUTH_BROKER_URL: "https://10.0.0.5/oauth-broker",
        OWNEVERYTHING_OAUTH_BROKER_TOKEN: "oec_broker_tok_456",
      }),
      undefined,
    );
    assert.equal(
      resolveOAuthBrokerConfig({
        OWNEVERYTHING_OAUTH_BROKER_URL: "http://127.0.0.1:4000/oauth-broker",
        OWNEVERYTHING_OAUTH_BROKER_TOKEN: "oec_broker_tok_123",
        NODE_ENV: "production",
      }),
      undefined,
    );
    assert.equal(warnings.length, 3);
    for (const msg of warnings) {
      assert.equal(msg.includes("oec_broker_tok"), false);
    }
    assert.match(warnings[0]!, /HTTPS is required/);
    assert.match(warnings[1]!, /private-network/);
  } finally {
    console.warn = origWarn;
  }

  assert.deepEqual(
    resolveOAuthBrokerConfig({
      OWNEVERYTHING_OAUTH_BROKER_URL: "http://127.0.0.1:4000/oauth-broker",
      OWNEVERYTHING_OAUTH_BROKER_TOKEN: "oec_broker_tok_123",
      OWNEVERYTHING_NANGO_URL: "https://legacy.nango.invalid",
      OWNEVERYTHING_NANGO_SECRET_KEY: "legacy_key_ignored",
      NODE_ENV: "test",
    }),
    {
      baseUrl: "http://127.0.0.1:4000/oauth-broker",
      secretKey: "oec_broker_tok_123",
      allowLoopbackHttp: true,
      allowPrivateNetwork: false,
      allowHttp: false,
    },
  );

  assert.deepEqual(
    resolveOAuthBrokerConfig({
      OWNEVERYTHING_OAUTH_BROKER_URL: "http://public.example.test/oauth-broker",
      OWNEVERYTHING_OAUTH_BROKER_TOKEN: "oec_broker_tok_123",
      OWNEVERYTHING_OAUTH_BROKER_ALLOW_INSECURE_HTTP: "1",
      OWNEVERYTHING_OAUTH_BROKER_ALLOW_PRIVATE_NETWORK: "1",
    }),
    {
      baseUrl: "http://public.example.test/oauth-broker",
      secretKey: "oec_broker_tok_123",
      allowLoopbackHttp: false,
      allowPrivateNetwork: true,
      allowHttp: true,
    },
  );

  assert.deepEqual(
    resolveOAuthBrokerConfig({
      OWNEVERYTHING_NANGO_URL: "https://nango.example.test",
      OWNEVERYTHING_NANGO_SECRET_KEY: "nango_sec_456",
    }),
    {
      baseUrl: "https://nango.example.test",
      secretKey: "nango_sec_456",
      allowLoopbackHttp: false,
      allowPrivateNetwork: false,
      allowHttp: false,
    },
  );
});

test("createNangoOAuthBroker refuses plain http://public.example.test without explicit allowHttp opt-in", async () => {
  const broker = createNangoOAuthBroker({
    baseUrl: "http://public.example.test/oauth-broker",
    secretKey: "oec_broker_tok_123",
    allowLoopbackHttp: true,
  });
  await assert.rejects(
    () =>
      broker.startAuthorization({
        organizationId: "org_1",
        connectionId: "conn_1",
        provider: "google",
        scopes: [],
        redirectUri: "https://app.example.test/cb",
        state: "st_1",
      }),
    /HTTPS is required for outbound URLs/,
  );
});

test(
  "Cloud OAuth broker env wiring executes full connect, callback, refresh, and revoke flow without leaking refresh tokens",
  skipWithoutDatabase(),
  async () => {
    const brokerToken = `oec_oauth_${randomBytes(24).toString("base64url")}`;
    const calls: string[] = [];

    interface VaultedConn {
      provider: string;
      connectionId: string;
      endUserId: string;
      accessToken: string;
      refreshToken: string;
      expiresAt: string;
      scopes: string;
      externalAccountLabel: string;
    }

    const sessions = new Map<
      string,
      {
        provider: string;
        endUserId: string;
        connectionId?: string;
        workspaceRedirectUri?: string;
        workspaceState?: string;
        consumed?: boolean;
      }
    >();
    const vaulted = new Map<string, VaultedConn>();
    let refreshCount = 0;

    const server: Server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      calls.push(`${req.method ?? "GET"} ${url.pathname}${url.search}`);

      if (
        url.pathname === "/oauth-broker/connect/sessions" &&
        req.method === "POST"
      ) {
        if (req.headers.authorization !== `Bearer ${brokerToken}`) {
          sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
        const body = (await readJsonBody(req)) as {
          end_user?: { id?: string };
          allowed_integrations?: string[];
        };
        const sessionToken = `oec_osess_${randomUUID()}`;
        sessions.set(sessionToken, {
          provider: body.allowed_integrations?.[0] ?? "google",
          endUserId: body.end_user?.id ?? "unknown",
        });
        sendJson(res, 201, { token: sessionToken, data: { token: sessionToken } });
        return;
      }

      if (url.pathname === "/oauth-broker/connect" && req.method === "GET") {
        const sessionToken = url.searchParams.get("session_token") ?? "";
        const connectionId = url.searchParams.get("connection_id") ?? "";
        const provider = url.searchParams.get("provider_config_key") ?? "";
        const redirectUri = url.searchParams.get("redirect_uri") ?? "";
        const workspaceState = url.searchParams.get("state") ?? "";
        const session = sessions.get(sessionToken);
        if (!session || session.consumed || session.provider !== provider) {
          sendJson(res, 400, { error: "Invalid session" });
          return;
        }
        session.connectionId = connectionId;
        session.workspaceRedirectUri = redirectUri;
        session.workspaceState = workspaceState;
        res.writeHead(302, {
          location: `https://upstream-idp.example.test/authorize?state=${encodeURIComponent(sessionToken)}`,
        });
        res.end();
        return;
      }

      const cbMatch = /^\/oauth-broker\/callback\/([^/]+)$/.exec(url.pathname);
      if (cbMatch && req.method === "GET") {
        const provider = decodeURIComponent(cbMatch[1]!);
        const state = url.searchParams.get("state") ?? "";
        const code = url.searchParams.get("code") ?? "";
        const session = sessions.get(state);
        if (
          !session ||
          !code ||
          session.consumed ||
          session.provider !== provider ||
          !session.connectionId ||
          !session.workspaceRedirectUri
        ) {
          sendJson(res, 400, { error: "Invalid callback" });
          return;
        }
        session.consumed = true;
        vaulted.set(`${provider}:${session.connectionId}`, {
          provider,
          connectionId: session.connectionId,
          endUserId: session.endUserId,
          accessToken: "ya29.initial-cloud-access-token",
          refreshToken: "1//vaulted-cloud-refresh-token-never-exported",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          scopes: "https://www.googleapis.com/auth/calendar.readonly",
          externalAccountLabel: "founder@acme.test",
        });
        const redirectBack = new URL(session.workspaceRedirectUri);
        redirectBack.searchParams.set("code", state);
        if (session.workspaceState) {
          redirectBack.searchParams.set("state", session.workspaceState);
        }
        res.writeHead(302, { location: redirectBack.toString() });
        res.end();
        return;
      }

      const connMatch = /^\/oauth-broker\/connection\/([^/]+)$/.exec(
        url.pathname,
      );
      if (connMatch) {
        if (req.headers.authorization !== `Bearer ${brokerToken}`) {
          sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
        const connectionId = decodeURIComponent(connMatch[1]!);
        const provider = url.searchParams.get("provider_config_key") ?? "";
        const key = `${provider}:${connectionId}`;
        if (req.method === "GET") {
          const record = vaulted.get(key);
          if (!record) {
            sendJson(res, 404, { error: "Connection not found" });
            return;
          }
          if (url.searchParams.get("force_refresh") === "true") {
            refreshCount += 1;
            record.accessToken = `ya29.refreshed-cloud-access-token-${refreshCount}`;
            record.expiresAt = new Date(Date.now() + 3_600_000).toISOString();
          }
          sendJson(res, 200, {
            connection_id: record.connectionId,
            provider_config_key: record.provider,
            end_user: {
              id: record.endUserId,
              display_name: record.externalAccountLabel,
            },
            credentials: {
              type: "OAUTH2",
              access_token: record.accessToken,
              // Refresh token stays vaulted inside Control Plane.
              refresh_token: null,
              expires_at: record.expiresAt,
              raw: { scope: record.scopes },
            },
          });
          return;
        }
        if (req.method === "DELETE") {
          if (!vaulted.delete(key)) {
            res.writeHead(404).end();
            return;
          }
          res.writeHead(204).end();
          return;
        }
      }

      sendJson(res, 404, { error: "Not found" });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const port = (server.address() as { port: number }).port;
    const brokerBaseUrl = `http://127.0.0.1:${port}/oauth-broker`;

    const connKey = randomB64Key();
    const agentKey = randomB64Key();
    const orgId = `grow3-oauth-${randomUUID()}`;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      OWNEVERYTHING_AUTH_MODE: "local",
      OWNEVERYTHING_PUBLIC_URL: "http://127.0.0.1:3000",
      OWNEVERYTHING_ORGANIZATION_ID: orgId,
      OWNEVERYTHING_AUTH_SECRET: randomBytes(32).toString("base64url"),
      OWNEVERYTHING_AGENT_ENCRYPTION_KEY: agentKey,
      OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY: connKey,
      OWNEVERYTHING_OAUTH_BROKER_URL: brokerBaseUrl,
      OWNEVERYTHING_OAUTH_BROKER_TOKEN: brokerToken,
      OWNEVERYTHING_OAUTH_BROKER_ALLOW_INSECURE_HTTP: "1",
      OWNEVERYTHING_NANGO_URL: "",
      OWNEVERYTHING_NANGO_SECRET_KEY: "",
    };

    const platform = createPlatform(databaseUrl!, createDefaultPlugins(env));
    try {
      await withEnvOverrides(
        {
          OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY: connKey,
          OWNEVERYTHING_AGENT_ENCRYPTION_KEY: agentKey,
          OWNEVERYTHING_AUTH_SECRET: env["OWNEVERYTHING_AUTH_SECRET"],
        },
        async () => {
          await ensureSchemaMigrated(platform);
      await enableApps(platform, orgId, ["inbox", "support"]);
          const owner = await createMember(platform, orgId, "owner", {
            rolePermissions,
          });
          const asOwner = call(platform, owner.principal);

          const broker = platform.ports.get(OAuthBrokerPort);
          assert.ok(broker, "OAuthBrokerPort must be registered from OWNEVERYTHING_OAUTH_BROKER_*");
          assert.equal(broker.id, "nango");

          const localRedirectUri = "http://127.0.0.1:3000/api/connections/callback";
          const brokerConnectionKey = `conn_${randomUUID()}`;
          const oauthState = `state_${randomUUID()}`;

          const { authorizationUrl } = await broker.startAuthorization({
            organizationId: orgId,
            connectionId: brokerConnectionKey,
            provider: "google",
            scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
            redirectUri: localRedirectUri,
            state: oauthState,
            ownerUserId: owner.userId,
          });

          const connectRes = await fetch(authorizationUrl, { redirect: "manual" });
          assert.equal(connectRes.status, 302);
          const idpLocation = new URL(connectRes.headers.get("location")!);
          const sessionState = idpLocation.searchParams.get("state")!;

          const callbackRes = await fetch(
            `${brokerBaseUrl}/callback/google?code=upstream_auth_code_1&state=${encodeURIComponent(sessionState)}`,
            { redirect: "manual" },
          );
          assert.equal(callbackRes.status, 302);
          const backToWorkspace = new URL(callbackRes.headers.get("location")!);
          assert.equal(backToWorkspace.searchParams.get("state"), oauthState);

          const exchanged = await broker.exchangeCode({
            organizationId: orgId,
            connectionId: brokerConnectionKey,
            provider: "google",
            code: backToWorkspace.searchParams.get("code")!,
            redirectUri: localRedirectUri,
          });
          assert.equal(exchanged.accessToken, "ya29.initial-cloud-access-token");
          assert.equal(exchanged.refreshToken, null);
          assert.equal(exchanged.externalAccountLabel, "founder@acme.test");

          const created = WorkspaceConnectionView.parse(
            await asOwner("workspace.connection.create", {
              domain: "calendar",
              provider: "google",
              label: "Founder Google Calendar",
              kind: "oauth2",
              scope: "workspace",
              broker: "nango",
              brokerConnectionId: exchanged.brokerConnectionId,
              externalAccountLabel: exchanged.externalAccountLabel,
              scopes: exchanged.scopes,
              expiresAt: exchanged.expiresAt,
              secrets: { accessToken: exchanged.accessToken },
            }),
          );

          const initialStored = await readConnectionSecrets(
            platform.db,
            orgId,
            created.id,
            connKey,
          );
          assert.deepEqual(initialStored, {
            accessToken: "ya29.initial-cloud-access-token",
          });

          const refreshed = await refreshConnectionToken({
            db: platform.db,
            organizationId: orgId,
            connectionId: created.id,
            broker,
            encryptionKey: connKey,
            leewaySeconds: 3600,
          });
          assert.equal(refreshed.refreshed, true);
          assert.equal(
            refreshed.accessToken,
            "ya29.refreshed-cloud-access-token-1",
          );

          const afterRefreshStored = await readConnectionSecrets(
            platform.db,
            orgId,
            created.id,
            connKey,
          );
          assert.deepEqual(afterRefreshStored, {
            accessToken: "ya29.refreshed-cloud-access-token-1",
          });
          assert.equal("refreshToken" in (afterRefreshStored ?? {}), false);

          await broker.revoke?.({
            organizationId: orgId,
            connectionId: created.id,
            provider: "google",
            brokerConnectionId: exchanged.brokerConnectionId ?? null,
          });
          const disconnected = WorkspaceConnectionView.parse(
            await asOwner("workspace.connection.disconnect", {
              id: created.id,
              expectedVersion: 2,
            }),
          );
          assert.equal(disconnected.status, "revoked");
          assert.equal(
            await readConnectionSecrets(platform.db, orgId, created.id, connKey),
            null,
          );
          assert.ok(
            calls.some((c) =>
              c.startsWith(`DELETE /oauth-broker/connection/${brokerConnectionKey}`),
            ),
          );
        },
      );
    } finally {
      await platform.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

async function runDirectSelfHostCleanRestore(options: {
  unifiedSecretEnvelope: boolean;
}): Promise<void> {
  const orgId = `grow3-restore-${options.unifiedSecretEnvelope ? "unified" : "legacy"}-${randomUUID()}`;
  const origin = "http://127.0.0.1:3000";
  const password = "SelfHost-Restore-Password-9921";
  const email = `owner-${randomUUID()}@example.test`;

  const agentEncryptionKey = randomB64Key();
  const sourceAuthSecret = `cloud-auth-secret-${randomBytes(24).toString("base64url")}`;
  const rotatedAuthSecret = `selfhost-auth-secret-${randomBytes(24).toString("base64url")}`;
  const unsubscribeSecret = `v1:${randomBytes(32).toString("base64url")}`;

  const appKey = options.unifiedSecretEnvelope
    ? parseEncryptionKey(agentEncryptionKey)
    : hkdfKey(sourceAuthSecret, "owneverything:workspace-apps:v1");
  const connKey = options.unifiedSecretEnvelope
    ? parseEncryptionKey(agentEncryptionKey)
    : hkdfKey(sourceAuthSecret, "owneverything:workspace-connections:v1");
  const inboxKey = options.unifiedSecretEnvelope
    ? parseEncryptionKey(agentEncryptionKey)
    : hkdfKey(sourceAuthSecret, "owneverything:inbox:encryption-v1");
  const opsKey = appKey;
  const remotePluginsKey = appKey;

  const preExportUnsubToken = signUnsubscribeToken(
    {
      organizationId: orgId,
      subject: "Subscriber@Example.com",
      kind: "address",
      scope: "marketing_all",
    },
    unsubscribeSecret,
  );

  // Build `.env.selfhost` matching `self-host-export.ts`
  const restoredEnv: NodeJS.ProcessEnv = {
    ...process.env,
    OWNEVERYTHING_AUTH_MODE: "local",
    OWNEVERYTHING_PUBLIC_URL: origin,
    OWNEVERYTHING_ORGANIZATION_ID: orgId,
    OWNEVERYTHING_AUTH_SECRET: rotatedAuthSecret,
    OWNEVERYTHING_UNSUBSCRIBE_SECRET: unsubscribeSecret,
    OWNEVERYTHING_AGENT_ENCRYPTION_KEY: agentEncryptionKey,
    OWNEVERYTHING_APP_ENCRYPTION_KEY: appKey.toString("base64"),
    OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY: connKey.toString("base64"),
    OWNEVERYTHING_INBOX_ENCRYPTION_KEY: inboxKey.toString("base64"),
    OWNEVERYTHING_OPS_ENCRYPTION_KEY: opsKey.toString("base64"),
    OWNEVERYTHING_REMOTE_PLUGINS_ENCRYPTION_KEY: remotePluginsKey.toString("base64"),
  };

  // Seed Cloud workspace rows + live Cloud session using sourceAuthSecret
  const seedPlatform = createPlatform(
    databaseUrl!,
    createDefaultPlugins({
      ...process.env,
      OWNEVERYTHING_AUTH_MODE: "local",
      OWNEVERYTHING_PUBLIC_URL: origin,
      OWNEVERYTHING_ORGANIZATION_ID: orgId,
      OWNEVERYTHING_AUTH_SECRET: sourceAuthSecret,
      OWNEVERYTHING_AGENT_ENCRYPTION_KEY: agentEncryptionKey,
    }),
  );

  let cloudCookie = "";
  const wsConnId = randomUUID();
  const agentConnId = randomUUID();
  const mailboxId = randomUUID();
  const opsSourceId = randomUUID();
  const extAppId = randomUUID();
  const nowIso = "2026-12-13T00:00:00.000Z";

  try {
    await ensureSchemaMigrated(seedPlatform);
    const cloudAuth = createAuth(
      seedPlatform.db,
      {
        mode: "local",
        baseURL: origin,
        secret: sourceAuthSecret,
        organizationId: orgId,
      },
      { provisioning: true },
    );
    const createdUser = await cloudAuth.api.signUpEmail({
      body: { email, password, name: "Export Owner" },
    });
    const userId = createdUser.user.id;
    await setMembership(seedPlatform.db, orgId, userId, "owner");

    const loginRes = await cloudAuth.handler(
      new Request(`${origin}/api/auth/sign-in/email`, {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          "x-real-ip": `198.18.${Math.floor(Math.random() * 250) + 1}.${Math.floor(Math.random() * 250) + 1}`,
        },
        body: JSON.stringify({ email, password }),
      }),
    );
    assert.equal(loginRes.status, 200);
    cloudCookie = extractCookies(loginRes);
    assert.ok(cloudCookie.length > 0);
    assert.ok(
      await cloudAuth.api.getSession({
        headers: new Headers({ cookie: cloudCookie }),
      }),
    );

    await seedPlatform.db.execute(sql`
      INSERT INTO "public"."workspace_apps" ("organization_id", "app_id", "enabled", "encrypted_secrets", "secret_keys", "version")
      VALUES (${orgId}, 'support', true, ${sealSecretRecord({ agentMailApiKey: "am_restore_secret" }, appKey, [orgId, "support", 1])}, '["agentMailApiKey"]'::jsonb, 1)
    `);
    await seedPlatform.db.execute(sql`
      INSERT INTO "public"."workspace_connections" ("id", "organization_id", "domain", "provider", "label", "kind", "encrypted_secrets", "secret_keys", "secret_version")
      VALUES (${wsConnId}, ${orgId}, 'chat', 'slack', 'Slack', 'oauth2', ${sealSecretRecord({ accessToken: "restore_chat_tok_1" }, connKey, [orgId, wsConnId, 1])}, '["accessToken"]'::jsonb, 1)
    `);
    await seedPlatform.db.execute(sql`
      INSERT INTO "public"."agents_connections" ("organization_id", "id", "name", "provider", "models", "encrypted_key", "version", "status", "created_at", "updated_at")
      VALUES (${orgId}, ${agentConnId}, 'Anthropic', 'anthropic', '[]'::jsonb, ${sealSecret("restore_provider_tok_1", parseEncryptionKey(agentEncryptionKey), [orgId, agentConnId, 1])}, 1, 'validated', ${nowIso}, ${nowIso})
    `);
    await seedPlatform.db.execute(sql`
      INSERT INTO "public"."agents_profiles" ("organization_id", "agent_id", "runner_kind", "encrypted_webhook_secret", "version", "created_at", "updated_at")
      VALUES (${orgId}, 'agent:coder', 'webhook', ${sealSecret("whsec_agent_restore", parseEncryptionKey(agentEncryptionKey), [orgId, "agent:coder", 1])}, 1, ${nowIso}, ${nowIso})
    `);
    await seedPlatform.db.execute(sql`
      INSERT INTO "public"."inbox_mailboxes" (
        "organization_id", "id", "owner_id", "name", "email",
        "credential", "credential_version", "provider",
        "webhook_secret_encrypted", "api_key_encrypted",
        "capture_since", "cursor", "next_sync_at"
      )
      VALUES (
        ${orgId}, ${mailboxId}, ${userId}, 'Restore Mail', 'mail@example.test',
        ${sealSecret("cred_restore", inboxKey, [orgId, mailboxId, 1])}, 1, 'gmail',
        ${sealSecret("wh_restore", inboxKey, [orgId, mailboxId, 1])},
        ${sealSecret("api_restore", inboxKey, [orgId, mailboxId, 1])},
        ${nowIso}, '{"historyId":null,"pageToken":null,"phase":"full","baseline":null}'::jsonb, ${nowIso}
      )
    `);
    await seedPlatform.db.execute(sql`
      INSERT INTO "public"."ops_sources" ("organization_id", "id", "key", "name", "encrypted_secret", "secret_version", "created_by")
      VALUES (${orgId}, ${opsSourceId}, 'pagerduty', 'PagerDuty', ${sealSecret("oeops_restore_secret", opsKey, ["ops.source", orgId, opsSourceId, 1])}, 1, ${userId})
    `);
    await seedPlatform.db.execute(sql`
      INSERT INTO "public"."remote_external_apps" ("organization_id", "id", "slug", "agent_id", "manifest", "state", "encrypted_secrets", "secret_keys", "secrets_version", "registered_by", "version")
      VALUES (
        ${orgId},
        ${extAppId},
        'linear-restore',
        'agent:coder',
        '{"schemaVersion":2,"id":"linear-restore","name":"Linear","version":"1.0.0","instance":{},"connection":{"kind":"none","fields":[]},"setupSchema":[{"key":"workspaceName","label":"Workspace","type":"string","required":false}]}'::jsonb,
        'enabled',
        ${sealSecret(JSON.stringify({ webhookSecret: "whsec_ext_restore", setupSecrets: { apiKey: "ext_restore_key" } }), remotePluginsKey, [orgId, extAppId, 1])},
        '["apiKey"]'::jsonb,
        1,
        ${userId},
        1
      )
    `);
  } finally {
    await seedPlatform.close();
  }

  // Boot restored self-hosted OSS directly from `.env.selfhost` WITHOUT migrate-org
  await withEnvOverrides(restoredEnv, async () => {
    const authConfig = readAuthConfig(restoredEnv);
    assert.ok(authConfig);
    assert.equal(authConfig.organizationId, orgId);

    const restoredPlatform = createPlatform(
      databaseUrl!,
      createDefaultPlugins(restoredEnv),
    );
    try {
      const restoredAuth = createAuth(restoredPlatform.db, authConfig);

      // 1. Live Cloud session cookie invalidated by rotated OWNEVERYTHING_AUTH_SECRET
      const oldSession = await restoredAuth.api.getSession({
        headers: new Headers({ cookie: cloudCookie }),
      });
      assert.equal(oldSession, null);

      // Fresh password sign-in works against preserved Postgres password hashes
      const freshLogin = await restoredAuth.handler(
        new Request(`${origin}/api/auth/sign-in/email`, {
          method: "POST",
          headers: {
            origin,
            "content-type": "application/json",
            "x-real-ip": `198.18.${Math.floor(Math.random() * 250) + 1}.${Math.floor(Math.random() * 250) + 1}`,
          },
          body: JSON.stringify({ email, password }),
        }),
      );
      assert.equal(freshLogin.status, 200);
      const freshPrincipal = await restoredAuth.api.getSession({
        headers: new Headers({ cookie: extractCookies(freshLogin) }),
      });
      assert.ok(freshPrincipal?.user.id);

      // 2. Pre-export /p/u/:token remains valid under preserved OWNEVERYTHING_UNSUBSCRIBE_SECRET
      const verifiedUnsub = verifyUnsubscribeToken(preExportUnsubToken, {
        expectedOrganizationId: orgId,
        secretEnv: restoredEnv["OWNEVERYTHING_UNSUBSCRIBE_SECRET"],
      });
      assert.equal(verifiedUnsub.ok, true);
      if (verifiedUnsub.ok) {
        assert.equal(verifiedUnsub.claims.sub, "subscriber@example.com");
      }

      // 3. All sealed secret tables decrypt cleanly using restoredEnv
      assert.deepEqual(
        await readAppSecrets(restoredPlatform.db, orgId, "support"),
        { agentMailApiKey: "am_restore_secret" },
      );
      assert.deepEqual(
        await readConnectionSecrets(restoredPlatform.db, orgId, wsConnId),
        { accessToken: "restore_chat_tok_1" },
      );

      const [agentConnRow] = await restoredPlatform.db.execute(
        sql`SELECT "encrypted_key" FROM "public"."agents_connections" WHERE "organization_id" = ${orgId} AND "id" = ${agentConnId}::uuid`,
      );
      assert.equal(
        openSecret(
          String(agentConnRow!["encrypted_key"]),
          parseEncryptionKey(restoredEnv["OWNEVERYTHING_AGENT_ENCRYPTION_KEY"]!),
          [orgId, agentConnId, 1],
        ),
        "restore_provider_tok_1",
      );

      const [agentProfRow] = await restoredPlatform.db.execute(
        sql`SELECT "encrypted_webhook_secret" FROM "public"."agents_profiles" WHERE "organization_id" = ${orgId} AND "agent_id" = 'agent:coder'`,
      );
      assert.equal(
        openSecret(
          String(agentProfRow!["encrypted_webhook_secret"]),
          parseEncryptionKey(restoredEnv["OWNEVERYTHING_AGENT_ENCRYPTION_KEY"]!),
          [orgId, "agent:coder", 1],
        ),
        "whsec_agent_restore",
      );

      const resolvedInboxKey = resolveInboxEncryptionKey(restoredEnv);
      assert.ok(resolvedInboxKey);
      const [mbRow] = await restoredPlatform.db.execute(
        sql`SELECT "credential", "webhook_secret_encrypted", "api_key_encrypted" FROM "public"."inbox_mailboxes" WHERE "organization_id" = ${orgId} AND "id" = ${mailboxId}::uuid`,
      );
      const parsedInboxKey = inboxCredentialKey(resolvedInboxKey);
      assert.equal(
        openInboxCredential(String(mbRow!["credential"]), parsedInboxKey, orgId, mailboxId, 1),
        "cred_restore",
      );
      assert.equal(
        openInboxCredential(String(mbRow!["webhook_secret_encrypted"]), parsedInboxKey, orgId, mailboxId, 1),
        "wh_restore",
      );
      assert.equal(
        openInboxCredential(String(mbRow!["api_key_encrypted"]), parsedInboxKey, orgId, mailboxId, 1),
        "api_restore",
      );

      const opsSecret = await storedSourceSecrets(
        restoredPlatform.db,
        orgId,
      ).secret("pagerduty");
      assert.deepEqual(opsSecret, {
        status: "stored",
        secret: "oeops_restore_secret",
      });

      // Executing workspace.externalApp.configure proves mod-remote-plugins opens
      // the existing encrypted_secrets column using restoredEnv without error.
      const asOwner = call(restoredPlatform, {
        organizationId: orgId,
        actor: { kind: "user", id: freshPrincipal.user.id },
        permissions: ["app:manage"],
      });
      const updatedExtApp = ExternalAppView.parse(
        await asOwner("workspace.externalApp.configure", {
          id: extAppId,
          expectedVersion: 1,
          config: { workspaceName: "Restored" },
        }),
      );
      assert.deepEqual(updatedExtApp.secretKeys, ["apiKey"]);
    } finally {
      await restoredPlatform.db
        .execute(
          sql`DELETE FROM "public"."inbox_mailboxes" WHERE "organization_id" = ${orgId}`,
        )
        .catch(() => {});
      await restoredPlatform.close();
    }
  });
}

test(
  "direct 3-step self-host clean restore decrypts all secrets and invalidates Cloud sessions for unifiedSecretEnvelope: true and false",
  skipWithoutDatabase(),
  async () => {
    await runDirectSelfHostCleanRestore({ unifiedSecretEnvelope: true });
    await runDirectSelfHostCleanRestore({ unifiedSecretEnvelope: false });
  },
);

test(
  "remapOrganizationAndReencryptSecrets with allowSameOrganization: true preserves organizationId and boots OSS with rotated auth secret",
  skipWithoutDatabase(),
  async () => {
    const orgId = `grow3-sameorg-${randomUUID()}`;
    const origin = "http://127.0.0.1:3000";
    const oldAgentKey = randomB64Key();
    const newAgentKey = randomB64Key();
    const sourceAuthSecret = `old-auth-${randomBytes(24).toString("base64url")}`;
    const rotatedAuthSecret = `new-auth-${randomBytes(24).toString("base64url")}`;
    const nowIso = "2026-12-13T00:00:00.000Z";

    const oldAppKey = hkdfKey(sourceAuthSecret, "owneverything:workspace-apps:v1");
    const oldConnKey = hkdfKey(sourceAuthSecret, "owneverything:workspace-connections:v1");
    const oldInboxKey = hkdfKey(sourceAuthSecret, "owneverything:inbox:encryption-v1");

    const seedPlatform = createPlatform(
      databaseUrl!,
      createDefaultPlugins({
        ...process.env,
        OWNEVERYTHING_AUTH_MODE: "local",
        OWNEVERYTHING_PUBLIC_URL: origin,
        OWNEVERYTHING_ORGANIZATION_ID: orgId,
        OWNEVERYTHING_AUTH_SECRET: sourceAuthSecret,
        OWNEVERYTHING_AGENT_ENCRYPTION_KEY: oldAgentKey,
      }),
    );

    const wsConnId = randomUUID();
    const agentConnId = randomUUID();
    const mailboxId = randomUUID();
    const opsSourceId = randomUUID();
    const extAppId = randomUUID();

    try {
      await ensureSchemaMigrated(seedPlatform);
      const owner = await createMember(seedPlatform, orgId, "owner", {
        rolePermissions,
      });

      await seedPlatform.db.execute(sql`
        INSERT INTO "public"."auth_session" ("policy_version", "id", "token", "user_id", "expires_at", "created_at", "updated_at")
        VALUES ('1', ${randomUUID()}, ${`tok_${randomUUID()}`}, ${owner.userId}, ${nowIso}, ${nowIso}, ${nowIso})
      `);
      await seedPlatform.db.execute(sql`
        INSERT INTO "public"."workspace_apps" ("organization_id", "app_id", "enabled", "encrypted_secrets", "secret_keys", "version")
        VALUES (${orgId}, 'support', true, ${sealSecretRecord({ agentMailApiKey: "am_reenc" }, oldAppKey, [orgId, "support", 1])}, '["agentMailApiKey"]'::jsonb, 1)
      `);
      await seedPlatform.db.execute(sql`
        INSERT INTO "public"."workspace_connections" ("id", "organization_id", "domain", "provider", "label", "kind", "encrypted_secrets", "secret_keys", "secret_version")
        VALUES (${wsConnId}, ${orgId}, 'chat', 'slack', 'Slack', 'oauth2', ${sealSecretRecord({ accessToken: "restore_chat_tok_reenc" }, oldConnKey, [orgId, wsConnId, 1])}, '["accessToken"]'::jsonb, 1)
      `);
      await seedPlatform.db.execute(sql`
        INSERT INTO "public"."agents_connections" ("organization_id", "id", "name", "provider", "models", "encrypted_key", "version", "status", "created_at", "updated_at")
        VALUES (${orgId}, ${agentConnId}, 'Anthropic', 'anthropic', '[]'::jsonb, ${sealSecret("restore_provider_tok_reenc", parseEncryptionKey(oldAgentKey), [orgId, agentConnId, 1])}, 1, 'validated', ${nowIso}, ${nowIso})
      `);
      await seedPlatform.db.execute(sql`
        INSERT INTO "public"."inbox_mailboxes" (
          "organization_id", "id", "owner_id", "name", "email",
          "credential", "credential_version", "provider",
          "capture_since", "cursor", "next_sync_at"
        )
        VALUES (
          ${orgId}, ${mailboxId}, ${owner.userId}, 'Reenc Mail', 'reenc@example.test',
          ${sealSecret("cred_reenc", oldInboxKey, [orgId, mailboxId, 1])}, 1, 'gmail',
          ${nowIso}, '{"historyId":null,"pageToken":null,"phase":"full","baseline":null}'::jsonb, ${nowIso}
        )
      `);
      await seedPlatform.db.execute(sql`
        INSERT INTO "public"."ops_sources" ("organization_id", "id", "key", "name", "encrypted_secret", "secret_version", "created_by")
        VALUES (${orgId}, ${opsSourceId}, 'pagerduty', 'PD', ${sealSecret("oeops_reenc", oldAppKey, ["ops.source", orgId, opsSourceId, 1])}, 1, ${owner.userId})
      `);
      await seedPlatform.db.execute(sql`
        INSERT INTO "public"."remote_external_apps" ("organization_id", "id", "slug", "agent_id", "manifest", "state", "encrypted_secrets", "secret_keys", "secrets_version", "registered_by", "version")
        VALUES (${orgId}, ${extAppId}, 'linear-reenc', 'agent:coder', '{"schemaVersion":2,"id":"linear-reenc","name":"Linear","version":"1.0.0","instance":{},"connection":{"kind":"none","fields":[]},"setupSchema":[{"key":"workspaceName","label":"Workspace","type":"string","required":false}]}'::jsonb, 'enabled', ${sealSecret(JSON.stringify({ webhookSecret: "whsec_ext_reenc", setupSecrets: { apiKey: "ext_reenc" } }), parseEncryptionKey(oldAgentKey), [orgId, extAppId, 1])}, '["apiKey"]'::jsonb, 1, ${owner.userId}, 1)
      `);

      const report = await remapOrganizationAndReencryptSecrets(seedPlatform.db, {
        sourceOrganizationId: orgId,
        targetOrganizationId: orgId,
        allowSameOrganization: true,
        sourceKeys: {
          agentEncryptionKey: oldAgentKey,
          authSecret: sourceAuthSecret,
        },
        targetKeys: {
          agentEncryptionKey: newAgentKey,
          authSecret: rotatedAuthSecret,
        },
      });

      assert.equal(report.sourceOrganizationId, orgId);
      assert.equal(report.targetOrganizationId, orgId);
      assert.equal(
        Number(
          (
            await seedPlatform.db.execute(
              sql`SELECT count(*)::int AS cnt FROM "public"."auth_session" WHERE "user_id" = ${owner.userId}`,
            )
          )[0]!["cnt"],
        ),
        0,
      );

      // Boot OSS with ONLY rotated OWNEVERYTHING_AUTH_SECRET + new OWNEVERYTHING_AGENT_ENCRYPTION_KEY
      const rotatedEnv: NodeJS.ProcessEnv = {
        ...process.env,
        OWNEVERYTHING_AUTH_MODE: "local",
        OWNEVERYTHING_PUBLIC_URL: origin,
        OWNEVERYTHING_ORGANIZATION_ID: orgId,
        OWNEVERYTHING_AUTH_SECRET: rotatedAuthSecret,
        OWNEVERYTHING_AGENT_ENCRYPTION_KEY: newAgentKey,
        OWNEVERYTHING_APP_ENCRYPTION_KEY: undefined,
        OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY: undefined,
        OWNEVERYTHING_INBOX_ENCRYPTION_KEY: undefined,
        OWNEVERYTHING_OPS_ENCRYPTION_KEY: undefined,
        OWNEVERYTHING_REMOTE_PLUGINS_ENCRYPTION_KEY: undefined,
      };

      await withEnvOverrides(rotatedEnv, async () => {
        const rotatedPlatform = createPlatform(
          databaseUrl!,
          createDefaultPlugins(rotatedEnv),
        );
        try {
          assert.deepEqual(
            await readAppSecrets(rotatedPlatform.db, orgId, "support"),
            { agentMailApiKey: "am_reenc" },
          );
          assert.deepEqual(
            await readConnectionSecrets(rotatedPlatform.db, orgId, wsConnId),
            { accessToken: "restore_chat_tok_reenc" },
          );
          assert.deepEqual(
            await storedSourceSecrets(rotatedPlatform.db, orgId).secret("pagerduty"),
            { status: "stored", secret: "oeops_reenc" },
          );

          const [mbRow] = await rotatedPlatform.db.execute(
            sql`SELECT "credential" FROM "public"."inbox_mailboxes" WHERE "organization_id" = ${orgId} AND "id" = ${mailboxId}::uuid`,
          );
          assert.equal(
            openInboxCredential(
              String(mbRow!["credential"]),
              inboxCredentialKey(resolveInboxEncryptionKey(rotatedEnv)!),
              orgId,
              mailboxId,
              1,
            ),
            "cred_reenc",
          );

          const [agentRow] = await rotatedPlatform.db.execute(
            sql`SELECT "encrypted_key" FROM "public"."agents_connections" WHERE "organization_id" = ${orgId} AND "id" = ${agentConnId}::uuid`,
          );
          assert.equal(
            openSecret(
              String(agentRow!["encrypted_key"]),
              parseEncryptionKey(newAgentKey),
              [orgId, agentConnId, 1],
            ),
            "restore_provider_tok_reenc",
          );

          const asOwner = call(rotatedPlatform, owner.principal);
          const extApp = ExternalAppView.parse(
            await asOwner("workspace.externalApp.configure", {
              id: extAppId,
              expectedVersion: 1,
              config: { workspaceName: "Rotated" },
            }),
          );
          assert.deepEqual(extApp.secretKeys, ["apiKey"]);
        } finally {
          await rotatedPlatform.db
            .execute(
              sql`DELETE FROM "public"."inbox_mailboxes" WHERE "organization_id" = ${orgId}`,
            )
            .catch(() => {});
          await rotatedPlatform.close();
        }
      });
    } finally {
      await seedPlatform.close();
    }
  },
);

test(
  "inbox and support outbound workers declare requiresSendBarrierClear and pause until signed suppression reconciliation completes",
  skipWithoutDatabase(),
  async () => {
    resetSendBarrierCacheForTests();
    const orgId = `grow3-worker-barrier-${randomUUID()}`;
    const barrierId = `sb_${randomUUID()}`;
    const tickSecret = `tick-secret-${randomBytes(24).toString("base64url")}`;
    const inboxKey = randomB64Key();

    const platform = createPlatform(
      databaseUrl!,
      createDefaultPlugins({
        ...process.env,
        OWNEVERYTHING_AUTH_MODE: "local",
        OWNEVERYTHING_PUBLIC_URL: "http://127.0.0.1:3000",
        OWNEVERYTHING_ORGANIZATION_ID: orgId,
        OWNEVERYTHING_AUTH_SECRET: randomBytes(32).toString("base64url"),
        OWNEVERYTHING_INBOX_ENCRYPTION_KEY: inboxKey,
      }),
    );

    try {
      await ensureSchemaMigrated(platform);
      await enableApps(platform, orgId, ["inbox", "support", "capture"]);

      const loopList = platform.workers.list();
      const inboxLoop = loopList.find(
        (l) => l.plugin === "inbox" && l.id === "mailbox-sync",
      );
      const supportLoop = loopList.find(
        (l) => l.plugin === "support" && l.id === "email-replies",
      );
      const captureDoiLoop = loopList.find(
        (l) => l.plugin === "capture" && l.id === "doi-dispatch",
      );
      assert.equal(captureDoiLoop?.requiresSendBarrierClear, true);
      assert.ok(captureDoiLoop?.wakeActions?.includes("workspace.suppression.reconcile"));
      assert.ok(captureDoiLoop?.wakeActions?.includes("workspace.email.barrier.clear"));
      assert.equal(inboxLoop?.requiresSendBarrierClear, undefined);
      assert.equal(supportLoop?.requiresSendBarrierClear, undefined);
      assert.ok(inboxLoop?.wakeActions?.includes("workspace.suppression.reconcile"));
      assert.ok(inboxLoop?.wakeActions?.includes("workspace.email.barrier.clear"));
      assert.ok(supportLoop?.wakeActions?.includes("workspace.suppression.reconcile"));
      assert.ok(supportLoop?.wakeActions?.includes("workspace.email.barrier.clear"));

      await withEnvOverrides(
        { OWNEVERYTHING_SEND_BARRIER: `pending_reconciliation:${barrierId}` },
        async () => {
          await assert.rejects(
            () => assertSendBarrierCleared(platform.db, orgId),
            (err: unknown) =>
              err instanceof ActionError &&
              err.code === "CONFLICT" &&
              /paused pending suppression reconciliation/.test(err.message),
          );
          const pausedResults = await platform.workers.runOnce(orgId);
          const pausedCapture = pausedResults.find(
            (r) => r.plugin === "capture" && r.id === "doi-dispatch",
          );
          assert.equal(pausedCapture?.status, "skipped_unconfigured");
          assert.equal(await runInboxOnce(platform, orgId, inboxKey), false);
          assert.equal(await runSupportEmailOnce(platform, orgId), false);

          const nowMs = Date.now();
          const timestamp = String(Math.floor(nowMs / 1000));
          const body = JSON.stringify({
            organizationId: orgId,
            barrierId,
            suppressions: [
              {
                channel: "email",
                matchKind: "address",
                targetNormalized: "blocked@example.test",
                scope: "marketing_all",
                reason: "unsubscribe",
                sourceEventId: `evt_${randomUUID()}`,
                createdAt: "2026-12-13T00:00:00.000Z",
              },
            ],
          });
          const signature = signTimestampedHmac(
            "v1",
            tickSecret,
            timestamp,
            body,
          );
          const workspace = {
            config: { organizationId: orgId },
            platform,
          } as unknown as Workspace;
          const res = await handleSuppressionReconcile(
            new Request("https://workspace.test/api/internal/suppressions/reconcile", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-OwnEverything-Timestamp": timestamp,
                "X-OwnEverything-Signature": signature,
              },
              body,
            }),
            workspace,
            { secret: tickSecret, now: () => nowMs },
          );
          assert.equal(res.status, 200);
          assert.deepEqual(await res.json(), {
            ok: true,
            barrierCleared: true,
            barrierId,
            replayedCount: 1,
            insertedCount: 1,
            portAppliedCount: 1,
          });

          // Both assertSendBarrierCleared and workers now pass without barrier pause.
          await assertSendBarrierCleared(platform.db, orgId);
          assert.equal(await runInboxOnce(platform, orgId, inboxKey), false);
          assert.equal(await runSupportEmailOnce(platform, orgId), false);
        },
      );
    } finally {
      resetSendBarrierCacheForTests();
      await platform.close();
    }
  },
);

test(
  "replayed suppressions via handleSuppressionReconcile block outbound sends in both support and inbox before provider adapters are called",
  skipWithoutDatabase(),
  async () => {
    resetSendBarrierCacheForTests();
    const orgId = `grow3-suppress-enforce-${randomUUID()}`;
    const tickSecret = `tick-secret-${randomBytes(24).toString("base64url")}`;
    const appKey = randomB64Key();
    const inboxKey = randomB64Key();
    const providerCalls: OutboundEmail[] = [];

    const mockOutboundAdapter: EmailOutbound = {
      provider: "agentmail",
      async send({ message }) {
        providerCalls.push(message);
        return {
          status: "sent",
          providerMessageId: `msg_${randomUUID()}`,
          internetMessageId: `<${randomUUID()}@example.test>`,
          providerThreadId: null,
        };
      },
    };

    const platform = createPlatform(databaseUrl!, [
      ...createDefaultPlugins({
        ...process.env,
        OWNEVERYTHING_AUTH_MODE: "local",
        OWNEVERYTHING_PUBLIC_URL: "http://127.0.0.1:3000",
        OWNEVERYTHING_ORGANIZATION_ID: orgId,
        OWNEVERYTHING_AUTH_SECRET: randomBytes(32).toString("base64url"),
        OWNEVERYTHING_APP_ENCRYPTION_KEY: appKey,
        OWNEVERYTHING_INBOX_ENCRYPTION_KEY: inboxKey,
      }).filter((p) => p.manifest.name !== "support-agentmail"),
      {
        manifest: {
          name: "test-email-outbound-override",
          version: "1.0.0",
          apiVersion: "^0.5",
          entities: [],
          permissions: [],
          publishes: [],
          subscribes: [],
          actions: [],
          provides: [EmailOutboundPort.key],
        },
        install({ ports }) {
          ports.provide("test-email-outbound-override", EmailOutboundPort, mockOutboundAdapter);
        },
      },
    ]);

    try {
      await ensureSchemaMigrated(platform);
      await enableApps(platform, orgId, ["support", "inbox"]);
      const owner = await createMember(platform, orgId, "owner", {
        rolePermissions,
      });

      await withEnvOverrides(
        {
          OWNEVERYTHING_APP_ENCRYPTION_KEY: appKey,
          OWNEVERYTHING_INBOX_ENCRYPTION_KEY: inboxKey,
        },
        async () => {
          const asOwner = call(platform, owner.principal);

          // 1. Configure support email channel & queue a reply to blocked@example.test
          await asOwner("workspace.app.configure", {
            appId: "support",
            config: {
              emailInbox: "support@acme.test",
            },
            secrets: {
              emailApiKey: "am_test_key_123",
            },
          });

          const ticket = (await asOwner("support.ticket.create", {
            subject: "Suppression test ticket",
            description: "Customer ticket",
          })) as { id: string };

          const draft = (await asOwner("support.reply.save", {
            ticketId: ticket.id,
            body: "This reply must be blocked by suppression replay",
            to: "blocked@example.test",
          })) as { id: string; version: number; status: string };
          assert.equal(draft.status, "draft");

          const supportReply = (await asOwner("support.reply.send", {
            id: draft.id,
            expectedVersion: draft.version,
          })) as { id: string; status: string };
          assert.equal(supportReply.status, "queued");

          // 2. Seed an inbox mailbox + queued compose reply to someone@blocked-domain.test
          const mailboxId = randomUUID();
          const threadId = randomUUID();
          const replyId = randomUUID();
          const nowIso = new Date().toISOString();
          await platform.db.execute(sql`
            INSERT INTO "public"."inbox_mailboxes" (
              "organization_id", "id", "owner_id", "name", "email",
              "credential_version", "provider", "api_key_encrypted",
              "capture_since", "cursor", "next_sync_at"
            )
            VALUES (
              ${orgId}, ${mailboxId}, ${owner.userId}, 'Support Resend', 'team@acme.test',
              1, 'resend', ${sealSecret("resend_key_123", inboxCredentialKey(inboxKey), [orgId, mailboxId, 1])},
              ${nowIso}, '{"historyId":null,"pageToken":null,"phase":"full","baseline":null}'::jsonb, ${nowIso}
            )
          `);
          await platform.db.execute(sql`
            INSERT INTO "public"."inbox_threads" (
              "organization_id", "id", "mailbox_id", "provider_id", "subject", "snippet", "updated_at"
            )
            VALUES (${orgId}, ${threadId}, ${mailboxId}, ${`compose:${replyId}`}, 'Blocked compose', '', ${nowIso})
          `);
          await platform.db.execute(sql`
            INSERT INTO "public"."inbox_replies" (
              "organization_id", "id", "mailbox_id", "thread_id", "kind",
              "to", "body", "subject", "status", "approved_by", "approved_at",
              "credential_version", "created_at"
            )
            VALUES (
              ${orgId}, ${replyId}, ${mailboxId}, ${threadId}, 'compose',
              'someone@blocked-domain.test', 'Must not send', 'Blocked compose',
              'queued', ${owner.userId}, ${nowIso}, 1, ${nowIso}
            )
          `);

          // 3. Replay suppressions via /api/internal/suppressions/reconcile:
          // - blocked@example.test: marketing_all complaint -> blocks transactional replies
          // - blocked-domain.test: marketing_all hard_bounce -> blocks transactional replies
          // - marketing-unsub@example.test: marketing_all unsubscribe -> must NOT block 1:1 transactional replies!
          // - outbound-unsub@example.test: outbound unsubscribe -> must NOT block human-approved 1:1 transactional replies!
          const nowMs = Date.now();
          const timestamp = String(Math.floor(nowMs / 1000));
          const body = JSON.stringify({
            organizationId: orgId,
            suppressions: [
              {
                channel: "email",
                matchKind: "address",
                targetNormalized: "blocked@example.test",
                scope: "marketing_all",
                reason: "complaint",
                sourceEventId: `evt_addr_${randomUUID()}`,
                createdAt: "2026-12-13T00:00:00.000Z",
              },
              {
                channel: "email",
                matchKind: "domain",
                targetNormalized: "blocked-domain.test",
                scope: "marketing_all",
                reason: "hard_bounce",
                sourceEventId: `evt_dom_${randomUUID()}`,
                createdAt: "2026-12-13T00:00:00.000Z",
              },
              {
                channel: "email",
                matchKind: "address",
                targetNormalized: "marketing-unsub@example.test",
                scope: "marketing_all",
                reason: "unsubscribe",
                sourceEventId: `evt_mkt_${randomUUID()}`,
                createdAt: "2026-12-13T00:00:00.000Z",
              },
              {
                channel: "email",
                matchKind: "address",
                targetNormalized: "outbound-unsub@example.test",
                scope: "outbound",
                reason: "unsubscribe",
                sourceEventId: `evt_out_${randomUUID()}`,
                createdAt: "2026-12-13T00:00:00.000Z",
              },
            ],
          });
          const workspace = {
            config: { organizationId: orgId },
            platform,
          } as unknown as Workspace;
          const res = await handleSuppressionReconcile(
            new Request("https://workspace.test/api/internal/suppressions/reconcile", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-OwnEverything-Timestamp": timestamp,
                "X-OwnEverything-Signature": signTimestampedHmac(
                  "v1",
                  tickSecret,
                  timestamp,
                  body,
                ),
              },
              body,
            }),
            workspace,
            { secret: tickSecret, now: () => nowMs },
          );
          assert.equal(res.status, 200);

          // 4. Run both workers -> zero provider sends, both replies marked cancelled with clear reason
          assert.equal(await runSupportEmailOnce(platform, orgId), true);
          assert.equal(
            await runInboxOnce(platform, orgId, inboxKey, {
              resendOutbound: mockOutboundAdapter,
            }),
            true,
          );
          assert.equal(providerCalls.length, 0);

          const [supportMsgRow] = await platform.db.execute(
            sql`SELECT "status", "error" FROM "public"."support_messages" WHERE "organization_id" = ${orgId} AND "id" = ${supportReply.id}::uuid`,
          );
          assert.equal(supportMsgRow?.["status"], "cancelled");
          assert.match(String(supportMsgRow?.["error"] ?? ""), /suppressed/i);

          const [inboxReplyRow] = await platform.db.execute(
            sql`SELECT "status", "error" FROM "public"."inbox_replies" WHERE "organization_id" = ${orgId} AND "id" = ${replyId}::uuid`,
          );
          assert.equal(inboxReplyRow?.["status"], "cancelled");
          assert.match(String(inboxReplyRow?.["error"] ?? ""), /suppressed/i);

          // 5. Marketing-only and outbound unsubscribes do NOT block human-approved 1:1 transactional Support replies.
          const mktDraft = (await asOwner("support.reply.save", {
            ticketId: ticket.id,
            body: "1:1 transactional ticket reply should still send",
            to: "marketing-unsub@example.test",
          })) as { id: string; version: number };
          const mktReply = (await asOwner("support.reply.send", {
            id: mktDraft.id,
            expectedVersion: mktDraft.version,
          })) as { id: string };
          assert.equal(await runSupportEmailOnce(platform, orgId), true);
          assert.equal(providerCalls.length, 1);
          assert.equal(providerCalls[0]?.to, "marketing-unsub@example.test");
          const [mktRow] = await platform.db.execute(
            sql`SELECT "status" FROM "public"."support_messages" WHERE "organization_id" = ${orgId} AND "id" = ${mktReply.id}::uuid`,
          );
          assert.equal(mktRow?.["status"], "sent");

          const outDraft = (await asOwner("support.reply.save", {
            ticketId: ticket.id,
            body: "Outbound unsubscribe should not block 1:1 Support reply",
            to: "outbound-unsub@example.test",
          })) as { id: string; version: number };
          const outReply = (await asOwner("support.reply.send", {
            id: outDraft.id,
            expectedVersion: outDraft.version,
          })) as { id: string };
          assert.equal(await runSupportEmailOnce(platform, orgId), true);
          assert.equal(providerCalls.length, 2);
          assert.equal(providerCalls[1]?.to, "outbound-unsub@example.test");
          const [outRow] = await platform.db.execute(
            sql`SELECT "status" FROM "public"."support_messages" WHERE "organization_id" = ${orgId} AND "id" = ${outReply.id}::uuid`,
          );
          assert.equal(outRow?.["status"], "sent");

          // 6. Transient DB error during pre-send suppression lookup defers cleanly back to "queued"
          //    without calling provider adapters and without marking the reply "uncertain".
          const deferDraft = (await asOwner("support.reply.save", {
            ticketId: ticket.id,
            body: "Transient DB failure test",
            to: "allowed@example.test",
          })) as { id: string; version: number };
          const deferSupportReply = (await asOwner("support.reply.send", {
            id: deferDraft.id,
            expectedVersion: deferDraft.version,
          })) as { id: string };

          const deferInboxReplyId = randomUUID();
          await platform.db.execute(sql`
            INSERT INTO "public"."inbox_replies" (
              "organization_id", "id", "mailbox_id", "thread_id", "kind",
              "to", "body", "subject", "status", "approved_by", "approved_at",
              "credential_version", "created_at"
            )
            VALUES (
              ${orgId}, ${deferInboxReplyId}, ${mailboxId}, ${threadId}, 'compose',
              'allowed@example.test', 'Defer test', 'Defer compose',
              'queued', ${owner.userId}, ${nowIso}, 1, ${nowIso}
            )
          `);

          const client = (
            platform.db as unknown as {
              $client: {
                unsafe: (...args: unknown[]) => unknown;
                begin: (
                  optionsOrFn: unknown,
                  maybeFn?: (txSql: { unsafe: (...args: unknown[]) => unknown }) => Promise<unknown>,
                ) => Promise<unknown>;
              };
            }
          ).$client;
          const origUnsafe = client.unsafe.bind(client);
          const origBegin = client.begin.bind(client);
          let failSupportLookup = true;
          let failInboxLookup = true;
          const wrapUnsafe = (baseUnsafe: (...args: unknown[]) => unknown) =>
            ((...args: unknown[]) => {
              const sqlText = String(args[0] ?? "");
              if (
                (failSupportLookup || failInboxLookup) &&
                sqlText.includes("workspace_replayed_suppressions")
              ) {
                if (failSupportLookup) failSupportLookup = false;
                else failInboxLookup = false;
                return {
                  values: () => Promise.reject(new Error("Transient suppression DB blip")),
                  then: (
                    _onFulfilled?: ((value: unknown) => unknown) | null,
                    onRejected?: ((reason: unknown) => unknown) | null,
                  ) =>
                    Promise.reject(new Error("Transient suppression DB blip")).then(
                      undefined,
                      onRejected,
                    ),
                };
              }
              return baseUnsafe(...args);
            }) as typeof client.unsafe;
          client.unsafe = wrapUnsafe(origUnsafe);
          client.begin = ((optionsOrFn: unknown, maybeFn?: (txSql: { unsafe: (...args: unknown[]) => unknown }) => Promise<unknown>) => {
            const actualFn =
              typeof optionsOrFn === "function"
                ? (optionsOrFn as (txSql: { unsafe: (...args: unknown[]) => unknown }) => Promise<unknown>)
                : maybeFn!;
            const wrappedFn = async (txSql: { unsafe: (...args: unknown[]) => unknown }) => {
              txSql.unsafe = wrapUnsafe(txSql.unsafe.bind(txSql));
              return actualFn(txSql);
            };
            return typeof optionsOrFn === "function"
              ? origBegin(wrappedFn)
              : origBegin(optionsOrFn, wrappedFn);
          }) as typeof client.begin;

          try {
            assert.equal(await runSupportEmailOnce(platform, orgId), false);
            assert.equal(
              await runInboxOnce(platform, orgId, inboxKey, {
                resendOutbound: mockOutboundAdapter,
              }),
              false,
            );
          } finally {
            client.unsafe = origUnsafe;
            client.begin = origBegin;
          }

          assert.equal(providerCalls.length, 2);
          const [deferredSupportRow] = await platform.db.execute(
            sql`SELECT "status", "lease_token" FROM "public"."support_messages" WHERE "organization_id" = ${orgId} AND "id" = ${deferSupportReply.id}::uuid`,
          );
          assert.equal(deferredSupportRow?.["status"], "queued");
          assert.equal(deferredSupportRow?.["lease_token"], null);

          const [deferredInboxRow] = await platform.db.execute(
            sql`SELECT "status" FROM "public"."inbox_replies" WHERE "organization_id" = ${orgId} AND "id" = ${deferInboxReplyId}::uuid`,
          );
          assert.equal(deferredInboxRow?.["status"], "queued");

          // 7. Repeated pre-claim deferrals across version increments stop after 5 attempts cleanly.
          const capDraft = (await asOwner("support.reply.save", {
            ticketId: ticket.id,
            body: "Bounded pre-claim retry cap test",
            to: "cap-test@example.test",
          })) as { id: string; version: number };
          const capReply = (await asOwner("support.reply.send", {
            id: capDraft.id,
            expectedVersion: capDraft.version,
          })) as { id: string };
          // Consume deferSupportReply first so capReply is next in queue.
          assert.equal(await runSupportEmailOnce(platform, orgId), true);
          assert.equal(providerCalls.length, 3);
          assert.equal(
            await runInboxOnce(platform, orgId, inboxKey, {
              resendOutbound: mockOutboundAdapter,
            }),
            true,
          );

          let remainingFailures = 6;
          const wrapAlwaysFail = (baseUnsafe: (...args: unknown[]) => unknown) =>
            ((...args: unknown[]) => {
              const sqlText = String(args[0] ?? "");
              if (
                remainingFailures > 0 &&
                sqlText.includes("workspace_replayed_suppressions")
              ) {
                remainingFailures -= 1;
                return {
                  values: () => Promise.reject(new Error("Persistent pre-claim DB blip")),
                  then: (
                    _onFulfilled?: ((value: unknown) => unknown) | null,
                    onRejected?: ((reason: unknown) => unknown) | null,
                  ) =>
                    Promise.reject(new Error("Persistent pre-claim DB blip")).then(
                      undefined,
                      onRejected,
                    ),
                };
              }
              return baseUnsafe(...args);
            }) as typeof client.unsafe;
          client.unsafe = wrapAlwaysFail(origUnsafe);
          client.begin = ((optionsOrFn: unknown, maybeFn?: (txSql: { unsafe: (...args: unknown[]) => unknown }) => Promise<unknown>) => {
            const actualFn =
              typeof optionsOrFn === "function"
                ? (optionsOrFn as (txSql: { unsafe: (...args: unknown[]) => unknown }) => Promise<unknown>)
                : maybeFn!;
            const wrappedFn = async (txSql: { unsafe: (...args: unknown[]) => unknown }) => {
              txSql.unsafe = wrapAlwaysFail(txSql.unsafe.bind(txSql));
              return actualFn(txSql);
            };
            return typeof optionsOrFn === "function"
              ? origBegin(wrappedFn)
              : origBegin(optionsOrFn, wrappedFn);
          }) as typeof client.begin;
          try {
            for (let attempt = 1; attempt <= 5; attempt++) {
              assert.equal(await runSupportEmailOnce(platform, orgId), false);
            }
            assert.equal(await runSupportEmailOnce(platform, orgId), true);
          } finally {
            client.unsafe = origUnsafe;
            client.begin = origBegin;
          }
          const [cappedRow] = await platform.db.execute(
            sql`SELECT "status", "error" FROM "public"."support_messages" WHERE "organization_id" = ${orgId} AND "id" = ${capReply.id}::uuid`,
          );
          assert.equal(cappedRow?.["status"], "cancelled");
          assert.match(String(cappedRow?.["error"] ?? ""), /retry limit reached/i);
        },
      );
    } finally {
      await platform.db
        .execute(
          sql`DELETE FROM "public"."inbox_mailboxes" WHERE "organization_id" = ${orgId}`,
        )
        .catch(() => {});
      resetSendBarrierCacheForTests();
      await platform.close();
    }
  },
);
