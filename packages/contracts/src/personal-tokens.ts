import { z } from "zod";
import { defineEvent } from "./events.ts";

/**
 * Self-serve Personal AI Connection credentials (ADR 0062).
 * Members issue them for interactive MCP clients; the secret is returned once
 * and stored only as a SHA-256 hash.
 */
export const PersonalTokenSecret = z
  .string()
  .regex(/^oe_user_[A-Za-z0-9_-]{43}$/);

export const PersonalTokenAuthMethod = z.enum(["token", "oauth"]);
export type PersonalTokenAuthMethod = z.infer<typeof PersonalTokenAuthMethod>;

export const PersonalTokenStatus = z.enum(["active", "expired", "revoked"]);
export type PersonalTokenStatus = z.infer<typeof PersonalTokenStatus>;

const ExpiresAt = z.iso.datetime({ offset: true }).nullable().default(null);

export const IssuePersonalToken = z.strictObject({
  name: z.string().trim().min(1).max(120),
  expiresAt: ExpiresAt,
});
export type IssuePersonalToken = z.infer<typeof IssuePersonalToken>;

export const RevokePersonalToken = z.strictObject({
  id: z.uuid(),
});
export type RevokePersonalToken = z.infer<typeof RevokePersonalToken>;

export const ListPersonalTokens = z.strictObject({
  includeRevoked: z.boolean().default(false),
  limit: z.number().int().min(1).max(100).default(50),
});
export type ListPersonalTokens = z.infer<typeof ListPersonalTokens>;

export const PersonalToken = z.object({
  id: z.uuid(),
  userId: z.string(),
  name: z.string(),
  authMethod: PersonalTokenAuthMethod,
  clientId: z.string().nullable(),
  status: PersonalTokenStatus,
  createdAt: z.string(),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
});
export type PersonalToken = z.infer<typeof PersonalToken>;

/** `secret` appears only in the first response; a retry replay omits it. */
export const IssuedPersonalToken = PersonalToken.extend({
  secret: PersonalTokenSecret.optional(),
});
export type IssuedPersonalToken = z.infer<typeof IssuedPersonalToken>;

export const personalTokenEvents = [
  defineEvent(
    "workspace.personalToken.changed",
    z.strictObject({
      tokenId: z.uuid(),
      userId: z.string(),
      authMethod: PersonalTokenAuthMethod,
      change: z.enum(["issued", "revoked"]),
    }),
  ),
] as const;
