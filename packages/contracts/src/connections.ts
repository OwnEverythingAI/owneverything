import { z } from "zod";
import { defineEvent } from "./events.ts";
import { definePort } from "./ports.ts";

export const ConnectionScope = z.enum(["workspace", "member"]);
export type ConnectionScope = z.infer<typeof ConnectionScope>;

export const ConnectionKind = z.enum([
  "oauth2",
  "api_key",
  "webhook_secret",
  "basic",
  "mcp",
  "custom",
]);
export type ConnectionKind = z.infer<typeof ConnectionKind>;

export const ConnectionStatus = z.enum([
  "pending",
  "active",
  "expired",
  "revoked",
  "error",
]);
export type ConnectionStatus = z.infer<typeof ConnectionStatus>;

export const ConnectionProviderKey = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-z][a-z0-9._-]*$/);
export type ConnectionProviderKey = z.infer<typeof ConnectionProviderKey>;

export const ConnectionDomainKey = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[a-z][a-z0-9-]*$/);
export type ConnectionDomainKey = z.infer<typeof ConnectionDomainKey>;

export const ConnectionMetadataValue = z.union([
  z.string().max(1000),
  z.boolean(),
  z.number().finite(),
  z.null(),
]);
export type ConnectionMetadataValue = z.infer<typeof ConnectionMetadataValue>;

export const ConnectionSecretKey = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-zA-Z][a-zA-Z0-9._-]*$/);
export type ConnectionSecretKey = z.infer<typeof ConnectionSecretKey>;

export const WorkspaceConnectionView = z.strictObject({
  id: z.uuid(),
  domain: ConnectionDomainKey,
  provider: ConnectionProviderKey,
  label: z.string(),
  kind: ConnectionKind,
  scope: ConnectionScope,
  ownerUserId: z.string().nullable(),
  externalAccountId: z.string().nullable(),
  externalAccountLabel: z.string().nullable(),
  broker: z.string(),
  brokerConnectionId: z.string().nullable(),
  scopes: z.array(z.string()),
  status: ConnectionStatus,
  expiresAt: z.iso.datetime().nullable(),
  lastRefreshedAt: z.iso.datetime().nullable(),
  lastError: z.string().nullable(),
  secretKeys: z.array(z.string()),
  metadata: z.record(z.string(), ConnectionMetadataValue),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type WorkspaceConnectionView = z.infer<typeof WorkspaceConnectionView>;

export const ListWorkspaceConnections = z.strictObject({
  domain: ConnectionDomainKey.optional(),
  provider: ConnectionProviderKey.optional(),
  scope: ConnectionScope.optional(),
  status: ConnectionStatus.optional(),
});
export type ListWorkspaceConnections = z.infer<typeof ListWorkspaceConnections>;

export const GetWorkspaceConnection = z.strictObject({
  id: z.uuid(),
});
export type GetWorkspaceConnection = z.infer<typeof GetWorkspaceConnection>;

export const CreateWorkspaceConnection = z.strictObject({
  domain: ConnectionDomainKey,
  provider: ConnectionProviderKey,
  label: z.string().trim().min(1).max(160),
  kind: ConnectionKind,
  scope: ConnectionScope.default("workspace"),
  externalAccountId: z.string().trim().min(1).max(200).nullable().optional(),
  externalAccountLabel: z.string().trim().min(1).max(200).nullable().optional(),
  broker: z.string().trim().min(1).max(80).default("direct"),
  brokerConnectionId: z.string().trim().min(1).max(200).nullable().optional(),
  scopes: z.array(z.string().trim().min(1).max(200)).max(64).default([]),
  status: ConnectionStatus.default("active"),
  expiresAt: z.iso.datetime().nullable().optional(),
  metadata: z
    .record(z.string().min(1).max(80), ConnectionMetadataValue)
    .optional(),
  secrets: z
    .record(ConnectionSecretKey, z.string().min(1).max(16384))
    .optional(),
});
export type CreateWorkspaceConnection = z.infer<typeof CreateWorkspaceConnection>;

export const UpdateWorkspaceConnection = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  label: z.string().trim().min(1).max(160).optional(),
  status: ConnectionStatus.optional(),
  externalAccountId: z.string().trim().min(1).max(200).nullable().optional(),
  externalAccountLabel: z.string().trim().min(1).max(200).nullable().optional(),
  broker: z.string().trim().min(1).max(80).optional(),
  brokerConnectionId: z.string().trim().min(1).max(200).nullable().optional(),
  scopes: z.array(z.string().trim().min(1).max(200)).max(64).optional(),
  expiresAt: z.iso.datetime().nullable().optional(),
  lastError: z.string().max(500).nullable().optional(),
  metadata: z
    .record(z.string().min(1).max(80), ConnectionMetadataValue)
    .optional(),
  secrets: z
    .record(ConnectionSecretKey, z.string().min(1).max(16384).nullable())
    .optional(),
});
export type UpdateWorkspaceConnection = z.infer<typeof UpdateWorkspaceConnection>;

export const DisconnectWorkspaceConnection = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
});
export type DisconnectWorkspaceConnection = z.infer<
  typeof DisconnectWorkspaceConnection
>;

export const OAuthBrokerTokenSet = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).nullable().optional(),
  tokenType: z.string().min(1).optional(),
  expiresAt: z.iso.datetime().nullable().optional(),
  scopes: z.array(z.string()).optional(),
  brokerConnectionId: z.string().min(1).nullable().optional(),
  externalAccountId: z.string().min(1).nullable().optional(),
  externalAccountLabel: z.string().min(1).nullable().optional(),
});
export type OAuthBrokerTokenSet = z.infer<typeof OAuthBrokerTokenSet>;

export const workspaceConnectionEvents = [
  defineEvent(
    "workspace.connection.changed",
    z.strictObject({
      id: z.uuid(),
      domain: ConnectionDomainKey,
      provider: ConnectionProviderKey,
      scope: ConnectionScope,
      status: ConnectionStatus,
      version: z.number().int().positive(),
      change: z.enum(["created", "updated", "disconnected", "refreshed"]),
    }),
  ),
] as const;

/**
 * Capability boundary for OAuth authorization, code exchange, token refresh,
 * and revocation across direct self-hosted flows and external credential
 * brokers such as Nango (ADR 0023).
 */
export interface OAuthBroker {
  readonly id: string;
  startAuthorization(input: {
    organizationId: string;
    connectionId: string;
    provider: string;
    scopes: readonly string[];
    redirectUri: string;
    state: string;
    ownerUserId?: string;
  }): Promise<{ authorizationUrl: string }>;
  exchangeCode(input: {
    organizationId: string;
    connectionId: string;
    provider: string;
    code: string;
    redirectUri: string;
  }): Promise<OAuthBrokerTokenSet>;
  getAccessToken(input: {
    organizationId: string;
    connectionId: string;
    provider: string;
    brokerConnectionId?: string | null;
    refreshToken?: string | null;
  }): Promise<OAuthBrokerTokenSet>;
  revoke?(input: {
    organizationId: string;
    connectionId: string;
    provider: string;
    brokerConnectionId?: string | null;
    refreshToken?: string | null;
  }): Promise<void>;
}

export const OAuthBrokerPort = definePort<OAuthBroker>(
  "connections.oauth-broker",
  "experimental",
);
