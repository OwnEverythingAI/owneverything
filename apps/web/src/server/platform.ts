import { hkdfSync } from "node:crypto";
import { rolePermissions } from "./role-permissions.ts";
import { contractEvents } from "./events.ts";
import { createAutomationsPlugin } from "@owneverything/mod-automations/server";
import { createCaptureServerPlugin } from "@owneverything/mod-capture/server";
import { createOutboundServerPlugin } from "@owneverything/mod-outbound/server";
import { createStudioServerPlugin } from "@owneverything/mod-studio/server";
import { studioWebhookPublisherPlugin } from "@owneverything/mod-studio/webhook";
import { studioBufferPublisherPlugin } from "@owneverything/mod-studio/buffer";
import { createInboxServerPlugin } from "@owneverything/mod-inbox/server";
import { gmailInboxPlugin } from "@owneverything/mod-inbox/gmail";
import {
  localObjectStoragePlugin,
  nangoOAuthBrokerPlugin,
  parseEncryptionKey,
  resolveLocalObjectStorageConfig,
  resolveS3ObjectStorageConfig,
  s3ObjectStoragePlugin,
  type NangoOAuthBrokerConfig,
  type OutboxOptions,
  type ServerPlugin,
} from "@owneverything/core";
import {
  createCloudScriptRunnerPlugin,
  createControlPlaneSuppressionMirrorPlugin,
  createCorePlugins,
  createPlatform as createHostPlatform,
  resolveControlPlaneSuppressionMirrorConfig,
  resolveUnsubscribeSecret,
  slackApprovalDeliveryPlugin,
} from "@owneverything/host/server";
import { createCrmServerPlugin } from "@owneverything/mod-crm/server";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import { createSupportServerPlugin } from "@owneverything/mod-support/server";
import { agentMailPlugin } from "@owneverything/mod-support/agentmail";
import { serverPlugin as documents } from "@owneverything/mod-documents/server";
import { serverPlugin as messaging } from "@owneverything/mod-messaging/server";
import { createMemoryServerPlugin } from "@owneverything/mod-memory/server";
import {
  slackOutboundPlugin,
  SlackOutboundConfig,
} from "@owneverything/mod-memory/slack-outbound";
import { serverPlugin as ops } from "@owneverything/mod-ops/server";
import {
  createGitHubServerPlugin,
  githubAppPlugin,
  type GitHubAppClientConfigInput,
} from "@owneverything/mod-github/server";
import { deriveGitHubEntitlementSecret } from "@owneverything/mod-github/webhook";
import { createCalendarServerPlugin } from "@owneverything/mod-calendar/server";
import { serverPlugin as reports } from "@owneverything/mod-reports/server";
import { createBillingServerPlugin } from "@owneverything/mod-billing/server";
import { createBroadcastsServerPlugin } from "@owneverything/mod-broadcasts/server";
import { resendBulkEmailPlugin } from "@owneverything/mod-broadcasts/resend";
import { createAgentsServerPlugin } from "@owneverything/mod-agents/server";
import { createRemotePluginsServerPlugin } from "@owneverything/mod-remote-plugins/server";
import { localSubprocessRuntimePlugin } from "@owneverything/mod-remote-plugins/local";
import {
  anthropicManagedAgentProviderPlugin,
  googleManagedAgentProviderPlugin,
  ollamaManagedAgentProviderPlugin,
  openAICompatibleManagedAgentProviderPlugin,
  openAIManagedAgentProviderPlugin,
} from "@owneverything/mod-agents/providers";

function safePublicUrl(
  raw: string | undefined,
  pathname: string,
): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    return new URL(pathname, trimmed).toString();
  } catch {
    return undefined;
  }
}

const INBOX_ENCRYPTION_HKDF_INFO = "owneverything:inbox:encryption-v1";
const BROADCASTS_ENCRYPTION_HKDF_INFO =
  "owneverything:broadcasts:credentials:v1";
const CAPTURE_TOKEN_HKDF_INFO = "owneverything:capture:token-v1";

export function resolveCaptureTokenSecret(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const explicit = env["OWNEVERYTHING_CAPTURE_TOKEN_SECRET"]?.trim();
  if (explicit) return explicit;
  const authSecret = env["OWNEVERYTHING_AUTH_SECRET"]?.trim();
  if (!authSecret) return undefined;
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(authSecret, "utf8"),
      Buffer.alloc(0),
      Buffer.from(CAPTURE_TOKEN_HKDF_INFO, "utf8"),
      32,
    ),
  ).toString("hex");
}

export function resolveGitHubEntitlementSecret(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const authSecret = env["OWNEVERYTHING_AUTH_SECRET"]?.trim();
  if (!authSecret) return undefined;
  return deriveGitHubEntitlementSecret(authSecret);
}

export function resolveGitHubAppConfig(
  env: NodeJS.ProcessEnv = process.env,
): GitHubAppClientConfigInput | undefined {
  const appId = (
    env["GITHUB_APP_ID"] ?? env["OWNEVERYTHING_GITHUB_APP_ID"]
  )?.trim();
  const privateKey = (
    env["GITHUB_APP_PRIVATE_KEY"] ?? env["OWNEVERYTHING_GITHUB_APP_PRIVATE_KEY"]
  )?.trim();
  const appSlug = (
    env["GITHUB_APP_SLUG"] ?? env["OWNEVERYTHING_GITHUB_APP_SLUG"]
  )?.trim();
  if (!appId || !privateKey || !appSlug) return undefined;
  const clientId = (
    env["GITHUB_CLIENT_ID"] ?? env["OWNEVERYTHING_GITHUB_CLIENT_ID"]
  )?.trim();
  const clientSecret = (
    env["GITHUB_CLIENT_SECRET"] ?? env["OWNEVERYTHING_GITHUB_CLIENT_SECRET"]
  )?.trim();
  return {
    appId,
    privateKey,
    appSlug,
    ...(clientId && clientSecret ? { clientId, clientSecret } : {}),
  };
}

export function resolveCapturePublicBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const raw = env["OWNEVERYTHING_PUBLIC_URL"]?.trim();
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password
    ) {
      return undefined;
    }
    return raw.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

function deriveInboxEncryptionKey(ikm: Buffer): string {
  return Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      Buffer.alloc(0),
      Buffer.from(INBOX_ENCRYPTION_HKDF_INFO, "utf8"),
      32,
    ),
  ).toString("base64");
}

export function resolveInboxEncryptionKey(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const explicit = env["OWNEVERYTHING_INBOX_ENCRYPTION_KEY"]?.trim();
  if (explicit) {
    return parseEncryptionKey(explicit, "Inbox encryption").toString("base64");
  }
  const appKey = env["OWNEVERYTHING_APP_ENCRYPTION_KEY"]?.trim();
  if (appKey) {
    return deriveInboxEncryptionKey(
      parseEncryptionKey(appKey, "App encryption"),
    );
  }
  const authSecret = env["OWNEVERYTHING_AUTH_SECRET"]?.trim();
  if (authSecret) {
    return deriveInboxEncryptionKey(Buffer.from(authSecret, "utf8"));
  }
  return undefined;
}

function deriveBroadcastsEncryptionKey(ikm: Buffer): string {
  return Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      Buffer.alloc(0),
      Buffer.from(BROADCASTS_ENCRYPTION_HKDF_INFO, "utf8"),
      32,
    ),
  ).toString("base64");
}

export function resolveBroadcastsEncryptionKey(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const explicit = env["OWNEVERYTHING_BROADCASTS_ENCRYPTION_KEY"]?.trim();
  if (explicit) {
    return parseEncryptionKey(explicit, "Broadcasts encryption").toString(
      "base64",
    );
  }
  const appKey = env["OWNEVERYTHING_APP_ENCRYPTION_KEY"]?.trim();
  if (appKey) {
    return deriveBroadcastsEncryptionKey(
      parseEncryptionKey(appKey, "App encryption"),
    );
  }
  const authSecret = env["OWNEVERYTHING_AUTH_SECRET"]?.trim();
  if (authSecret) {
    return deriveBroadcastsEncryptionKey(Buffer.from(authSecret, "utf8"));
  }
  return undefined;
}

export function resolveResendApiUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const raw = env["OWNEVERYTHING_RESEND_API_URL"]?.trim();
  if (!raw) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    console.warn("Ignoring invalid OWNEVERYTHING_RESEND_API_URL: invalid URL");
    return undefined;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    console.warn(
      "Ignoring OWNEVERYTHING_RESEND_API_URL: only https:// or loopback http:// URLs are supported",
    );
    return undefined;
  }
  if (parsed.username || parsed.password || !parsed.hostname) {
    console.warn(
      "Ignoring OWNEVERYTHING_RESEND_API_URL: embedded credentials and empty hosts are disallowed",
    );
    return undefined;
  }
  if (parsed.protocol === "http:") {
    const allowInsecure =
      env["NODE_ENV"] === "test" ||
      env["NODE_ENV"] === "development" ||
      env["OWNEVERYTHING_RESEND_ALLOW_INSECURE_HTTP"] === "1";
    if (!isLoopbackBrokerHostname(parsed.hostname) || !allowInsecure) {
      console.warn(
        `Ignoring OWNEVERYTHING_RESEND_API_URL (${parsed.origin}): HTTPS is required outside loopback test/dev`,
      );
      return undefined;
    }
  }
  return parsed.toString().replace(/\/+$/, "");
}

function isLoopbackBrokerHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "::1" ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
}

function isPrivateLiteralIp(hostname: string): boolean {
  const unbracketed = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(unbracketed)) {
    const parts = unbracketed.split(".").map(Number);
    if (parts.some((n) => n < 0 || n > 255)) return false;
    const [a, b] = parts as [number, number, number, number];
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (unbracketed.includes(":")) {
    const first = unbracketed.split(":")[0] ?? "";
    if (/^f[cd][0-9a-f]{2}$/.test(first)) return true;
  }
  return false;
}

function buildOAuthBrokerConfig(
  rawUrl: string | undefined,
  rawSecretKey: string | undefined,
  env: NodeJS.ProcessEnv,
  envPrefix: "OWNEVERYTHING_OAUTH_BROKER_URL" | "OWNEVERYTHING_NANGO_URL",
): NangoOAuthBrokerConfig | undefined {
  if (!rawUrl || !rawSecretKey) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    console.warn(`Ignoring invalid ${envPrefix}: URL could not be parsed`);
    return undefined;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    console.warn(`Ignoring ${envPrefix}: only https:// or http:// URLs are supported`);
    return undefined;
  }
  if (parsed.username || parsed.password || !parsed.hostname) {
    console.warn(`Ignoring ${envPrefix}: embedded credentials and empty hosts are disallowed`);
    return undefined;
  }

  const allowInsecureHttp =
    env["OWNEVERYTHING_OAUTH_BROKER_ALLOW_INSECURE_HTTP"] === "1";
  const allowPrivateNetwork =
    env["OWNEVERYTHING_OAUTH_BROKER_ALLOW_PRIVATE_NETWORK"] === "1";
  const isLoopback = isLoopbackBrokerHostname(parsed.hostname);
  const allowLoopbackHttp =
    isLoopback && (allowInsecureHttp || env["NODE_ENV"] === "test");

  if (parsed.protocol === "http:") {
    if (isLoopback) {
      if (!allowLoopbackHttp) {
        console.warn(
          `Ignoring ${envPrefix} (${parsed.origin}): plain http:// loopback URLs require OWNEVERYTHING_OAUTH_BROKER_ALLOW_INSECURE_HTTP=1 outside tests`,
        );
        return undefined;
      }
    } else if (!allowInsecureHttp) {
      console.warn(
        `Ignoring ${envPrefix} (${parsed.origin}): HTTPS is required unless OWNEVERYTHING_OAUTH_BROKER_ALLOW_INSECURE_HTTP=1`,
      );
      return undefined;
    }
  }

  if (isPrivateLiteralIp(parsed.hostname) && !allowPrivateNetwork) {
    console.warn(
      `Ignoring ${envPrefix} (${parsed.origin}): private-network targets require OWNEVERYTHING_OAUTH_BROKER_ALLOW_PRIVATE_NETWORK=1`,
    );
    return undefined;
  }

  return {
    baseUrl: rawUrl,
    secretKey: rawSecretKey,
    allowLoopbackHttp,
    allowPrivateNetwork,
    allowHttp: allowInsecureHttp,
  };
}

export function resolveOAuthBrokerConfig(
  env: NodeJS.ProcessEnv = process.env,
): NangoOAuthBrokerConfig | undefined {
  const brokerUrl = env["OWNEVERYTHING_OAUTH_BROKER_URL"]?.trim();
  const brokerToken = env["OWNEVERYTHING_OAUTH_BROKER_TOKEN"]?.trim();
  if (brokerUrl || brokerToken) {
    return buildOAuthBrokerConfig(
      brokerUrl,
      brokerToken,
      env,
      "OWNEVERYTHING_OAUTH_BROKER_URL",
    );
  }
  const nangoUrl = env["OWNEVERYTHING_NANGO_URL"]?.trim();
  const nangoSecretKey = env["OWNEVERYTHING_NANGO_SECRET_KEY"]?.trim();
  return buildOAuthBrokerConfig(
    nangoUrl,
    nangoSecretKey,
    env,
    "OWNEVERYTHING_NANGO_URL",
  );
}

/**
 * Build the default plugin list from an explicit environment object so tests
 * and custom hosts can compose fresh platforms without relying on module-load
 * `process.env` state.
 */
export function createDefaultPlugins(
  env: NodeJS.ProcessEnv = process.env,
): readonly ServerPlugin[] {
  const inboxEncryptionKey = resolveInboxEncryptionKey(env);
  const inboxGoogleClientId =
    env["OWNEVERYTHING_INBOX_GOOGLE_CLIENT_ID"]?.trim();
  const inboxGoogleClientSecret =
    env["OWNEVERYTHING_INBOX_GOOGLE_CLIENT_SECRET"]?.trim();
  const inboxCallbackUrl = safePublicUrl(
    env["OWNEVERYTHING_PUBLIC_URL"],
    "/api/inbox/google/callback",
  );
  const inboxGmailPubSubTopic =
    env["OWNEVERYTHING_INBOX_GMAIL_PUBSUB_TOPIC"]?.trim();
  const agentEncryptionKey =
    env["OWNEVERYTHING_AGENT_ENCRYPTION_KEY"]?.trim();
  const outboundEncryptionKey =
    env["OWNEVERYTHING_OUTBOUND_ENCRYPTION_KEY"]?.trim();
  const studioEncryptionKey =
    env["OWNEVERYTHING_STUDIO_ENCRYPTION_KEY"]?.trim();
  const googlePlacesApiKey =
    env["OWNEVERYTHING_GOOGLE_PLACES_API_KEY"]?.trim();
  const rawPublicUrl = env["OWNEVERYTHING_PUBLIC_URL"]?.trim();
  const captureTokenSecret = resolveCaptureTokenSecret(env);
  const githubEntitlementSecret = resolveGitHubEntitlementSecret(env);
  const githubAppConfig = resolveGitHubAppConfig(env);
  const capturePublicBaseUrl = resolveCapturePublicBaseUrl(env);
  const broadcastsEncryptionKey = resolveBroadcastsEncryptionKey(env);
  const broadcastsUnsubscribeSecret = resolveUnsubscribeSecret(env);
  const broadcastsWebhookSigningSecret =
    env["OWNEVERYTHING_EMAIL_WEBHOOK_SIGNING_SECRET"]?.trim() || undefined;
  const resendApiUrl = resolveResendApiUrl(env);
  const localPort = /^\d+$/.test(env["PORT"]?.trim() ?? "")
    ? env["PORT"]!.trim()
    : "3000";
  const remoteGatewayUrl = safePublicUrl(rawPublicUrl, "/api/mcp");
  const agentGatewayUrl =
    remoteGatewayUrl ??
    (!rawPublicUrl ? `http://127.0.0.1:${localPort}/api/mcp` : undefined);
  const localArtifactsEnv =
    env["OWNEVERYTHING_REMOTE_PLUGINS_LOCAL_ARTIFACTS"]?.trim();
  const agentMailApiUrl = env["OWNEVERYTHING_AGENTMAIL_API_URL"]?.trim();
  const approvalsInboxUrl = safePublicUrl(rawPublicUrl, "/approvals");
  const oauthBrokerConfig = resolveOAuthBrokerConfig(env);
  const suppressionMirrorConfig =
    resolveControlPlaneSuppressionMirrorConfig(env);
  const s3StorageConfig = resolveS3ObjectStorageConfig(env);
  const localStorageConfig = s3StorageConfig
    ? undefined
    : resolveLocalObjectStorageConfig(env);
  const sandboxUrl = env["OWNEVERYTHING_SANDBOX_URL"]?.trim();
  const sandboxToken = env["OWNEVERYTHING_SANDBOX_TOKEN"]?.trim();
  const allowInsecureSandboxHttp =
    env["OWNEVERYTHING_SANDBOX_ALLOW_INSECURE_HTTP"] === "1" ||
    env["NODE_ENV"] === "development" ||
    env["NODE_ENV"] === "test";

  return [
    ...createCorePlugins({ rolePermissions }),
    ...(s3StorageConfig ? [s3ObjectStoragePlugin(s3StorageConfig)] : []),
    ...(localStorageConfig
      ? [localObjectStoragePlugin(localStorageConfig)]
      : []),
    createCrmServerPlugin(
      googlePlacesApiKey ? { googlePlacesApiKey } : undefined,
    ),
    projects,
    // The role map lets the reply worker recheck a sender's grants (ADR 0080).
    createSupportServerPlugin({ rolePermissions }),
    // Support's mail transport. Keys are workspace settings, not environment;
    // the optional URL only selects another AgentMail region.
    agentMailPlugin(agentMailApiUrl ? { baseUrl: agentMailApiUrl } : {}),
    documents,
    messaging,
    createMemoryServerPlugin({ rolePermissions }),
    // Outbound Slack replies (ADR 0041): the bot token is injected here, never read by the adapter.
    slackOutboundPlugin(
      (() => {
        const parsed = SlackOutboundConfig.safeParse({
          teamId: env["OWNEVERYTHING_SLACK_TEAM_ID"],
          botToken: env["OWNEVERYTHING_SLACK_BOT_TOKEN"],
        });
        return parsed.success ? parsed.data : undefined;
      })(),
    ),
    // Slack approval cards (ADR 0063). The bot token is resolved from the
    // workspace's active Slack connection via OAuthBrokerPort or a local
    // botToken secret at send time, never from the environment.
    slackApprovalDeliveryPlugin(
      approvalsInboxUrl
        ? { rolePermissions, inboxUrl: approvalsInboxUrl }
        : undefined,
    ),
    ops,
    createGitHubServerPlugin(
      githubEntitlementSecret
        ? { entitlementSecret: githubEntitlementSecret }
        : {},
    ),
    githubAppPlugin(githubAppConfig),
    // Shared and personal calendars (ADR 0050). Feeds recheck the member's current role.
    createCalendarServerPlugin({ rolePermissions }),
    // Read-only operating reports over other modules' public read actions (ADR 0055).
    reports,
    // Invoicing, payment links, outbound invoice email, and payment tracking (ADR 0085).
    createBillingServerPlugin({ rolePermissions }),
    // Audience email campaigns, scheduled delivery, suppression lists, and one-click unsubscribe (ADR 0086).
    createBroadcastsServerPlugin({
      rolePermissions,
      ...(capturePublicBaseUrl ? { publicUrl: capturePublicBaseUrl } : {}),
      ...(broadcastsUnsubscribeSecret
        ? { unsubscribeSecret: broadcastsUnsubscribeSecret }
        : {}),
      ...(broadcastsEncryptionKey
        ? { encryptionKey: broadcastsEncryptionKey }
        : {}),
      ...(broadcastsWebhookSigningSecret
        ? { webhookSigningSecret: broadcastsWebhookSigningSecret }
        : {}),
    }),
    resendBulkEmailPlugin(resendApiUrl ? { baseUrl: resendApiUrl } : {}),
    createInboxServerPlugin({
      rolePermissions,
      ...(inboxEncryptionKey ? { encryptionKey: inboxEncryptionKey } : {}),
      ...(inboxGoogleClientId ? { googleClientId: inboxGoogleClientId } : {}),
      ...(inboxCallbackUrl ? { callbackUrl: inboxCallbackUrl } : {}),
      ...(inboxGmailPubSubTopic
        ? { gmailPubSubTopic: inboxGmailPubSubTopic }
        : {}),
    }),
    gmailInboxPlugin(
      inboxGoogleClientId && inboxGoogleClientSecret
        ? {
            clientId: inboxGoogleClientId,
            clientSecret: inboxGoogleClientSecret,
          }
        : undefined,
    ),
    createAgentsServerPlugin({
      rolePermissions,
      ...(agentEncryptionKey ? { encryptionKey: agentEncryptionKey } : {}),
      ...(agentGatewayUrl ? { gatewayUrl: agentGatewayUrl } : {}),
    }),
    anthropicManagedAgentProviderPlugin(),
    openAIManagedAgentProviderPlugin(),
    googleManagedAgentProviderPlugin(),
    openAICompatibleManagedAgentProviderPlugin(),
    ollamaManagedAgentProviderPlugin(),
    // Typed event-to-action rules (ADR 0043). They run with the responsible
    // member's current grants from this role map.
    createAutomationsPlugin({ rolePermissions, events: contractEvents }),
    createCaptureServerPlugin({
      rolePermissions,
      ...(captureTokenSecret ? { tokenSecret: captureTokenSecret } : {}),
      ...(capturePublicBaseUrl ? { publicBaseUrl: capturePublicBaseUrl } : {}),
    }),
    createOutboundServerPlugin({
      rolePermissions,
      ...(outboundEncryptionKey ? { encryptionKey: outboundEncryptionKey } : {}),
    }),
    createStudioServerPlugin({
      rolePermissions,
      ...(capturePublicBaseUrl ? { publicBaseUrl: capturePublicBaseUrl } : {}),
      ...(studioEncryptionKey ? { encryptionKey: studioEncryptionKey } : {}),
    }),
    studioWebhookPublisherPlugin({
      allowLoopbackHttp:
        env["NODE_ENV"] === "test" || env["NODE_ENV"] === "development",
    }),
    studioBufferPublisherPlugin({
      ...(env["OWNEVERYTHING_BUFFER_API_URL"]?.trim()
        ? { apiUrl: env["OWNEVERYTHING_BUFFER_API_URL"]!.trim() }
        : {}),
      allowLoopbackHttp:
        env["NODE_ENV"] === "test" || env["NODE_ENV"] === "development",
    }),
    // Remote plugins (ADR 0044). The local subprocess adapter is for development
    // only and is NOT isolation.
    createRemotePluginsServerPlugin({
      rolePermissions,
      ...(remoteGatewayUrl ? { gatewayUrl: remoteGatewayUrl } : {}),
      ...(agentGatewayUrl ? { externalAppGatewayUrl: agentGatewayUrl } : {}),
    }),
    localSubprocessRuntimePlugin(
      localArtifactsEnv
        ? {
            artifacts: localArtifactsEnv
              .split(",")
              .map((path) => path.trim())
              .filter(Boolean)
              .map((path) => ({ path })),
          }
        : undefined,
    ),
    nangoOAuthBrokerPlugin(oauthBrokerConfig),
    createControlPlaneSuppressionMirrorPlugin(suppressionMirrorConfig),
    createCloudScriptRunnerPlugin({
      ...(sandboxUrl ? { endpointUrl: sandboxUrl } : {}),
      ...(sandboxToken ? { token: sandboxToken } : {}),
      allowLoopbackHttp: allowInsecureSandboxHttp,
      allowPrivateNetwork: allowInsecureSandboxHttp,
      allowHttp: allowInsecureSandboxHttp,
      useEnvAllowedPrivateHosts: true,
    }),
  ];
}

/**
 * One list for web, CLI and worker; customer hosts append their policy plugins here.
 * Core plugins (team, workspace) come first so modules can invoke `workspace.*` and `team.*`.
 */
export const defaultPlugins: readonly ServerPlugin[] = createDefaultPlugins(
  process.env,
);

/** The customer composition root passes its own explicit list; later overrides must name their targets. */
export function createPlatform(
  databaseUrl: string,
  contributions: readonly ServerPlugin[] = defaultPlugins,
  outboxOptions: OutboxOptions = {},
  platformOptions: { enablePostgresListen?: boolean } = {},
) {
  return createHostPlatform(
    databaseUrl,
    contributions,
    outboxOptions,
    platformOptions,
  );
}
