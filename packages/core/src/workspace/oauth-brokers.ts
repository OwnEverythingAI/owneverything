import {
  OAuthBrokerPort,
  OAuthBrokerTokenSet,
  PLUGIN_API_VERSION,
  type OAuthBroker,
} from "@owneverything/contracts";
import { z } from "zod";
import { ActionError } from "../actions/registry.ts";
import type { ServerPlugin } from "../plugins/server.ts";
import {
  safeOutboundFetch,
  scrubSecrets,
  validateOutboundUrlSyntax,
  type OutboundUrlOptions,
} from "../security/outbound.ts";

export interface DirectOAuthProviderConfig {
  authorizationUrl: string;
  tokenUrl: string;
  revocationUrl?: string;
  clientId: string;
  clientSecret: string;
  extraAuthParams?: Readonly<Record<string, string>>;
  allowLoopbackHttp?: boolean;
  allowPrivateNetwork?: boolean;
  allowHttp?: boolean;
}

export interface NangoOAuthBrokerConfig {
  baseUrl: string;
  secretKey: string;
  connectSessionUrl?: string;
  allowLoopbackHttp?: boolean;
  allowPrivateNetwork?: boolean;
  allowHttp?: boolean;
}

const DirectTokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).nullable().optional(),
  token_type: z.string().min(1).optional(),
  expires_in: z.number().finite().positive().optional(),
  scope: z.string().optional(),
});

const NangoConnectSessionResponse = z.object({
  data: z
    .object({
      token: z.string().min(1).optional(),
      connect_link: z.string().min(1).optional(),
    })
    .optional(),
  token: z.string().min(1).optional(),
  connect_link: z.string().min(1).optional(),
  authorizationUrl: z.string().min(1).optional(),
});

const NangoConnectionResponse = z.object({
  connection_id: z.string().min(1).optional(),
  provider_config_key: z.string().min(1).optional(),
  end_user: z
    .object({
      id: z.string().min(1).optional(),
      email: z.string().min(1).optional(),
      display_name: z.string().min(1).optional(),
    })
    .optional(),
  credentials: z.object({
    type: z.string().optional(),
    access_token: z.string().min(1),
    refresh_token: z.string().min(1).nullable().optional(),
    expires_at: z.iso.datetime().nullable().optional(),
    raw: z
      .object({
        scope: z.string().optional(),
      })
      .optional(),
  }),
});

export interface OAuthBrokerFetchOptions {
  fetch?: typeof fetch;
  resolveDns?: OutboundUrlOptions["resolveDns"];
}

function outboundOptionsFor(
  flags: {
    allowLoopbackHttp?: boolean;
    allowPrivateNetwork?: boolean;
    allowHttp?: boolean;
  },
  fetchOrOptions?: typeof fetch | OAuthBrokerFetchOptions,
): OutboundUrlOptions & { fetcher?: typeof fetch } {
  const allowLoopbackHttp = flags.allowLoopbackHttp ?? false;
  const allowPrivateNetwork = flags.allowPrivateNetwork ?? false;
  const allowHttp = flags.allowHttp ?? false;
  const fetcher =
    typeof fetchOrOptions === "function" ? fetchOrOptions : fetchOrOptions?.fetch;
  const resolveDns =
    typeof fetchOrOptions === "function" ? undefined : fetchOrOptions?.resolveDns;
  return {
    allowLoopbackHttp,
    allowPrivateNetwork,
    allowHttp,
    ...(fetcher ? { fetcher } : {}),
    ...(resolveDns ? { resolveDns } : {}),
  };
}

function normalizeDirectTokenSet(
  raw: z.infer<typeof DirectTokenResponse>,
  fallbackRefreshToken?: string | null,
): OAuthBrokerTokenSet {
  return OAuthBrokerTokenSet.parse({
    accessToken: raw.access_token,
    refreshToken:
      raw.refresh_token !== undefined ? raw.refresh_token : fallbackRefreshToken,
    ...(raw.token_type ? { tokenType: raw.token_type } : {}),
    expiresAt:
      raw.expires_in !== undefined
        ? new Date(Date.now() + raw.expires_in * 1000).toISOString()
        : null,
    ...(raw.scope
      ? { scopes: raw.scope.split(/\s+/).filter(Boolean) }
      : {}),
  });
}

/**
 * Direct OAuth 2.0 broker for self-hosted deployments configuring their own
 * provider `clientId` / `clientSecret` pairs.
 */
export function createDirectOAuthBroker(
  providers: Readonly<Record<string, DirectOAuthProviderConfig>>,
  fetchImpl?: typeof fetch | OAuthBrokerFetchOptions,
): OAuthBroker {
  function requireConfig(provider: string): DirectOAuthProviderConfig {
    const cfg = providers[provider];
    if (!cfg) {
      throw new ActionError(
        "INVALID_INPUT",
        `OAuth provider "${provider}" is not configured`,
      );
    }
    return cfg;
  }

  return {
    id: "direct",

    async startAuthorization(input) {
      const cfg = requireConfig(input.provider);
      const { url } = validateOutboundUrlSyntax(
        cfg.authorizationUrl,
        outboundOptionsFor(cfg, fetchImpl),
      );
      for (const [key, value] of Object.entries(cfg.extraAuthParams ?? {})) {
        url.searchParams.set(key, value);
      }
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", cfg.clientId);
      url.searchParams.set("redirect_uri", input.redirectUri);
      url.searchParams.set("state", input.state);
      if (input.scopes.length > 0) {
        url.searchParams.set("scope", input.scopes.join(" "));
      }
      return { authorizationUrl: url.toString() };
    },

    async exchangeCode(input) {
      const cfg = requireConfig(input.provider);
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: input.redirectUri,
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
      });
      const response = await safeOutboundFetch(
        cfg.tokenUrl,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
          body: body.toString(),
        },
        outboundOptionsFor(cfg, fetchImpl),
      );
      if (!response.ok) {
        const text = scrubSecrets(await response.text(), [
          cfg.clientSecret,
          input.code,
        ]);
        throw new Error(
          `Direct OAuth token exchange failed (${response.status}): ${text}`,
        );
      }
      const parsed = DirectTokenResponse.parse(await response.json());
      return normalizeDirectTokenSet(parsed);
    },

    async getAccessToken(input) {
      const cfg = requireConfig(input.provider);
      if (!input.refreshToken) {
        throw new ActionError(
          "INVALID_INPUT",
          `Refresh token is required for direct provider "${input.provider}"`,
        );
      }
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: input.refreshToken,
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
      });
      const response = await safeOutboundFetch(
        cfg.tokenUrl,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
          body: body.toString(),
        },
        outboundOptionsFor(cfg, fetchImpl),
      );
      if (!response.ok) {
        const text = scrubSecrets(await response.text(), [
          cfg.clientSecret,
          input.refreshToken,
        ]);
        throw new Error(
          `Direct OAuth token refresh failed (${response.status}): ${text}`,
        );
      }
      const parsed = DirectTokenResponse.parse(await response.json());
      return normalizeDirectTokenSet(parsed, input.refreshToken);
    },

    async revoke(input) {
      const cfg = requireConfig(input.provider);
      if (!cfg.revocationUrl || !input.refreshToken) return;
      const body = new URLSearchParams({
        token: input.refreshToken,
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
      });
      const response = await safeOutboundFetch(
        cfg.revocationUrl,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
          body: body.toString(),
        },
        outboundOptionsFor(cfg, fetchImpl),
      );
      if (!response.ok && response.status !== 404) {
        const text = scrubSecrets(await response.text(), [
          cfg.clientSecret,
          input.refreshToken,
        ]);
        throw new Error(
          `Direct OAuth token revocation failed (${response.status}): ${text}`,
        );
      }
    },
  };
}

function parseNangoTokenSet(
  rawPayload: unknown,
  fallbackConnectionId: string,
): OAuthBrokerTokenSet {
  const parsed = NangoConnectionResponse.parse(rawPayload);
  const scopeStr = parsed.credentials.raw?.scope;
  return OAuthBrokerTokenSet.parse({
    accessToken: parsed.credentials.access_token,
    refreshToken: parsed.credentials.refresh_token ?? null,
    ...(parsed.credentials.type ? { tokenType: parsed.credentials.type } : {}),
    expiresAt: parsed.credentials.expires_at ?? null,
    ...(scopeStr ? { scopes: scopeStr.split(/\s+/).filter(Boolean) } : {}),
    brokerConnectionId: parsed.connection_id ?? fallbackConnectionId,
    ...(parsed.end_user?.id ? { externalAccountId: parsed.end_user.id } : {}),
    ...(parsed.end_user?.display_name ?? parsed.end_user?.email
      ? {
          externalAccountLabel:
            parsed.end_user?.display_name ?? parsed.end_user?.email,
        }
      : {}),
  });
}

/**
 * Nango-backed OAuth broker adapter (`connections.oauth-broker`). Keeps master
 * OAuth client secrets inside Nango (either on a central control plane or an
 * optional self-hosted Nango deployment) while exposing uniform tokens to core.
 */
export function createNangoOAuthBroker(
  config: NangoOAuthBrokerConfig,
  fetchImpl?: typeof fetch | OAuthBrokerFetchOptions,
): OAuthBroker {
  const outbound = outboundOptionsFor(config, fetchImpl);
  const baseUrl = config.baseUrl.endsWith("/")
    ? config.baseUrl
    : `${config.baseUrl}/`;

  async function nangoRequest(
    pathOrUrl: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const targetUrl = /^https?:\/\//i.test(pathOrUrl)
      ? pathOrUrl
      : new URL(pathOrUrl.replace(/^\//, ""), baseUrl).toString();
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${config.secretKey}`);
    headers.set("Accept", "application/json");
    const response = await safeOutboundFetch(
      targetUrl,
      { ...init, headers },
      outbound,
    );
    return response;
  }

  return {
    id: "nango",

    async startAuthorization(input) {
      const sessionTarget = config.connectSessionUrl ?? "connect/sessions";
      const response = await nangoRequest(sessionTarget, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          end_user: {
            id: input.ownerUserId ?? input.organizationId,
            organization_id: input.organizationId,
          },
          allowed_integrations: [input.provider],
        }),
      });
      if (!response.ok) {
        const text = scrubSecrets(await response.text(), [config.secretKey]);
        throw new Error(
          `Nango connect session failed (${response.status}): ${text}`,
        );
      }
      const session = NangoConnectSessionResponse.parse(await response.json());
      const directLink =
        session.authorizationUrl ??
        session.connect_link ??
        session.data?.connect_link;
      if (directLink) {
        const url = new URL(directLink);
        return { authorizationUrl: url.toString() };
      }
      const token = session.token ?? session.data?.token;
      if (!token) {
        throw new Error("Nango connect session did not return a connect link or token");
      }
      const url = new URL("connect", baseUrl);
      url.searchParams.set("session_token", token);
      url.searchParams.set("connection_id", input.connectionId);
      url.searchParams.set("provider_config_key", input.provider);
      url.searchParams.set("redirect_uri", input.redirectUri);
      url.searchParams.set("state", input.state);
      return { authorizationUrl: url.toString() };
    },

    async exchangeCode(input) {
      const path = new URL(`connection/${encodeURIComponent(input.connectionId)}`, baseUrl);
      path.searchParams.set("provider_config_key", input.provider);
      const response = await nangoRequest(path.toString(), { method: "GET" });
      if (!response.ok) {
        const text = scrubSecrets(await response.text(), [
          config.secretKey,
          input.code,
        ]);
        throw new Error(
          `Nango connection lookup failed (${response.status}): ${text}`,
        );
      }
      return parseNangoTokenSet(await response.json(), input.connectionId);
    },

    async getAccessToken(input) {
      const targetId = input.brokerConnectionId || input.connectionId;
      const path = new URL(`connection/${encodeURIComponent(targetId)}`, baseUrl);
      path.searchParams.set("provider_config_key", input.provider);
      path.searchParams.set("force_refresh", "true");
      const response = await nangoRequest(path.toString(), { method: "GET" });
      if (!response.ok) {
        const text = scrubSecrets(await response.text(), [
          config.secretKey,
          input.refreshToken,
        ]);
        throw new Error(
          `Nango token refresh failed (${response.status}): ${text}`,
        );
      }
      return parseNangoTokenSet(await response.json(), targetId);
    },

    async revoke(input) {
      const targetId = input.brokerConnectionId || input.connectionId;
      const path = new URL(`connection/${encodeURIComponent(targetId)}`, baseUrl);
      path.searchParams.set("provider_config_key", input.provider);
      const response = await nangoRequest(path.toString(), {
        method: "DELETE",
      });
      if (!response.ok && response.status !== 404) {
        const text = scrubSecrets(await response.text(), [config.secretKey]);
        throw new Error(
          `Nango connection revocation failed (${response.status}): ${text}`,
        );
      }
    },
  };
}

/**
 * Optional capability adapter plugin providing `OAuthBrokerPort` backed by a
 * Nango server. No-ops cleanly when `baseUrl` or `secretKey` is unset.
 */
export function nangoOAuthBrokerPlugin(
  config?: NangoOAuthBrokerConfig,
): ServerPlugin {
  return {
    manifest: {
      name: "connections-nango",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      description:
        "Optional Nango OAuth broker adapter for workspace connections.",
      entities: [],
      permissions: [],
      publishes: [],
      subscribes: [],
      actions: [],
      provides: [OAuthBrokerPort.key],
    },
    install({ ports }) {
      if (config?.baseUrl && config.secretKey) {
        ports.provide(
          "connections-nango",
          OAuthBrokerPort,
          createNangoOAuthBroker(config),
        );
      }
    },
  };
}
