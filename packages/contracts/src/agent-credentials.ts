import { z } from "zod";
import { defineEvent } from "./events.ts";

/**
 * Remote agent credentials (ADR 0039). Core issues them for managed agent
 * identities; the secret is returned once and stored only as a hash.
 */
export const AgentCredentialSecret = z
  .string()
  .regex(/^oe_agent_[A-Za-z0-9_-]{43}$/);
const AgentId = z.string().min(1).max(200);
const Permissions = z.array(z.string().min(1).max(100)).min(1).max(100);
const ExpiresAt = z.iso.datetime({ offset: true }).nullable().default(null);

export const IssueAgentCredential = z.strictObject({
  agentId: AgentId,
  /** Each must be held by the issuer and guard an agent-callable action. */
  permissions: Permissions,
  expiresAt: ExpiresAt,
});
export const RotateAgentCredential = z.strictObject({
  agentId: AgentId,
  /** The current credential version. */
  expectedVersion: z.number().int().positive(),
  /** Omit to keep the current list. */
  permissions: Permissions.optional(),
  expiresAt: ExpiresAt,
});
export const RevokeAgentCredential = z.strictObject({
  agentId: AgentId,
  expectedVersion: z.number().int().positive(),
});
export const ListAgentCredentials = z.strictObject({
  agentId: AgentId.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});

export const AgentCredential = z.object({
  agentId: z.string(),
  version: z.number().int().positive(),
  permissions: z.array(z.string()),
  status: z.enum(["active", "expired", "revoked"]),
  createdBy: z.string(),
  createdAt: z.string(),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  revokedBy: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
});
/** `secret` appears only in the first response; a retry replay omits it. */
export const IssuedAgentCredential = AgentCredential.extend({
  secret: AgentCredentialSecret.optional(),
});

export const agentCredentialEvents = [
  defineEvent(
    "workspace.agentCredential.changed",
    z.strictObject({
      agentId: z.string(),
      version: z.number().int().positive(),
      change: z.enum(["issued", "rotated", "revoked"]),
    }),
  ),
] as const;
