import { hkdfSync } from "node:crypto";
import { rolePermissions } from "./role-permissions.ts";
import { contractEvents } from "./events.ts";
import { createAutomationsPlugin } from "@owneverything/mod-automations/server";
import { createCaptureServerPlugin } from "@owneverything/mod-capture/server";
import { createInboxServerPlugin } from "@owneverything/mod-inbox/server";
import { gmailInboxPlugin } from "@owneverything/mod-inbox/gmail";
import {
  nangoOAuthBrokerPlugin,
  parseEncryptionKey,
  type OutboxOptions,
  type ServerPlugin,
} from "@owneverything/core";
import {
  corePlugins,
  createCloudScriptRunnerPlugin,
  createPlatform as createHostPlatform,
  slackApprovalDeliveryPlugin,
} from "@owneverything/host/server";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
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
import { serverPlugin as github } from "@owneverything/mod-github/server";
import { createCalendarServerPlugin } from "@owneverything/mod-calendar/server";
import { serverPlugin as reports } from "@owneverything/mod-reports/server";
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

export function resolveCapturePublicBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const raw = env["OWNEVERYTHING_PUBLIC_URL"]?.trim();
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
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

const inboxEncryptionKey = resolveInboxEncryptionKey();
const inboxGoogleClientId =
  process.env["OWNEVERYTHING_INBOX_GOOGLE_CLIENT_ID"]?.trim();
const inboxGoogleClientSecret =
  process.env["OWNEVERYTHING_INBOX_GOOGLE_CLIENT_SECRET"]?.trim();
const inboxCallbackUrl = safePublicUrl(
  process.env["OWNEVERYTHING_PUBLIC_URL"],
  "/api/inbox/google/callback",
);
const inboxGmailPubSubTopic =
  process.env["OWNEVERYTHING_INBOX_GMAIL_PUBSUB_TOPIC"]?.trim();
const agentEncryptionKey =
  process.env["OWNEVERYTHING_AGENT_ENCRYPTION_KEY"]?.trim();
const rawPublicUrl = process.env["OWNEVERYTHING_PUBLIC_URL"]?.trim();
const captureTokenSecret = resolveCaptureTokenSecret();
const capturePublicBaseUrl = resolveCapturePublicBaseUrl();
const localPort = /^\d+$/.test(process.env["PORT"]?.trim() ?? "")
  ? process.env["PORT"]!.trim()
  : "3000";
const remoteGatewayUrl = safePublicUrl(rawPublicUrl, "/api/mcp");
const agentGatewayUrl =
  remoteGatewayUrl ??
  (!rawPublicUrl ? `http://127.0.0.1:${localPort}/api/mcp` : undefined);
const localArtifactsEnv =
  process.env["OWNEVERYTHING_REMOTE_PLUGINS_LOCAL_ARTIFACTS"]?.trim();
const agentMailApiUrl = process.env["OWNEVERYTHING_AGENTMAIL_API_URL"]?.trim();
const approvalsInboxUrl = safePublicUrl(rawPublicUrl, "/approvals");
const nangoUrl = process.env["OWNEVERYTHING_NANGO_URL"]?.trim();
const nangoSecretKey = process.env["OWNEVERYTHING_NANGO_SECRET_KEY"]?.trim();
const sandboxUrl = process.env["OWNEVERYTHING_SANDBOX_URL"]?.trim();
const sandboxToken = process.env["OWNEVERYTHING_SANDBOX_TOKEN"]?.trim();
const allowInsecureSandboxHttp =
  process.env["OWNEVERYTHING_SANDBOX_ALLOW_INSECURE_HTTP"] === "1" ||
  process.env["NODE_ENV"] === "development" ||
  process.env["NODE_ENV"] === "test";

/**
 * One list for web, CLI and worker; customer hosts append their policy plugins here.
 * Core plugins (team, workspace) come first so modules can invoke `workspace.*` and `team.*`.
 */
export const defaultPlugins: readonly ServerPlugin[] = [
  ...corePlugins,
  crm,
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
        teamId: process.env["OWNEVERYTHING_SLACK_TEAM_ID"],
        botToken: process.env["OWNEVERYTHING_SLACK_BOT_TOKEN"],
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
  github,
  // Shared and personal calendars (ADR 0050). Feeds recheck the member's current role.
  createCalendarServerPlugin({ rolePermissions }),
  // Read-only operating reports over other modules' public read actions (ADR 0055).
  reports,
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
  nangoOAuthBrokerPlugin(
    nangoUrl && nangoSecretKey
      ? {
          baseUrl: nangoUrl,
          secretKey: nangoSecretKey,
          allowLoopbackHttp: true,
          allowPrivateNetwork: true,
        }
      : undefined,
  ),
  createCloudScriptRunnerPlugin({
    ...(sandboxUrl ? { endpointUrl: sandboxUrl } : {}),
    ...(sandboxToken ? { token: sandboxToken } : {}),
    allowLoopbackHttp: allowInsecureSandboxHttp,
    allowPrivateNetwork: allowInsecureSandboxHttp,
    allowHttp: allowInsecureSandboxHttp,
    useEnvAllowedPrivateHosts: true,
  }),
];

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
