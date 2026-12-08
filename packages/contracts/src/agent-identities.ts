import { z } from "zod";
import { AgentAutonomyPolicy } from "./approvals.ts";
import { defineEvent } from "./events.ts";

/**
 * Workspace-registered agent identities (ADR 0058). A registered identity is a
 * managed identity (ADR 0022) that owners create directly, without a module
 * workflow, and give explicit resource grants. Its ID is `agent:<slug>`.
 */
export const RegisteredAgentId = z
  .string()
  .regex(
    /^agent:[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/,
    "Use agent: followed by lowercase letters, digits and dashes",
  );
const Name = z.string().trim().min(1).max(100);
const AgentDescription = z.string().trim().max(1000);
const Description = AgentDescription.default("");
const Version = z.number().int().positive();
const UserId = z.string().min(1).max(200);

export const RegisterAgentIdentity = z.strictObject({
  agentId: RegisteredAgentId,
  name: Name,
  description: Description,
  /** A current workspace owner or editor who answers for the agent. */
  responsibleUserId: UserId,
  autonomyPolicy: AgentAutonomyPolicy.optional(),
});
export const UpdateAgentIdentity = z.strictObject({
  agentId: RegisteredAgentId,
  expectedVersion: Version,
  name: Name.optional(),
  description: AgentDescription.optional(),
  autonomyPolicy: AgentAutonomyPolicy.optional(),
});
export const AgentIdentityChange = z.strictObject({
  agentId: RegisteredAgentId,
  expectedVersion: Version,
});
export const SetAgentIdentityPolicy = z.strictObject({
  agentId: RegisteredAgentId,
  expectedVersion: Version,
  autonomyPolicy: AgentAutonomyPolicy,
});
/** Explicit takeover: an owner names a new responsible member. */
export const ReassignAgentIdentity = z.strictObject({
  agentId: RegisteredAgentId,
  expectedVersion: Version,
  responsibleUserId: UserId,
});
export const AgentProjectGrant = z.strictObject({
  id: z.uuid(),
  /** Project-scoped read/propose/write grant. */
  access: z.enum(["read", "propose", "write"]),
});
export const AgentResourceGrant = z.strictObject({
  id: z.uuid(),
  access: z.enum(["read", "write"]),
});
export const AgentIdentityGrants = z.strictObject({
  projects: z.array(AgentProjectGrant).max(100).default([]),
  /** Channels the agent may read (or write when specified with `{ id, access: "write" }`). */
  channels: z
    .array(z.union([z.uuid(), AgentResourceGrant]))
    .max(100)
    .default([]),
  /** Document spaces the agent may read (or write when specified with `{ id, access: "write" }`). */
  documentSpaces: z
    .array(z.union([z.uuid(), AgentResourceGrant]))
    .max(100)
    .default([]),
  /** Whether the agent may be named on, and read, published Memory briefs. */
  briefs: z.boolean().default(false),
});
/** Replaces every grant of the identity at once. */
export const SetAgentIdentityGrants = z.strictObject({
  agentId: RegisteredAgentId,
  expectedVersion: Version,
  grants: AgentIdentityGrants,
});
export const GetAgentIdentity = z.strictObject({ agentId: RegisteredAgentId });
export const ListAgentIdentities = z.strictObject({
  after: RegisteredAgentId.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});

export const AgentIdentity = z.object({
  agentId: z.string(),
  name: z.string(),
  description: z.string(),
  responsibleUserId: z.string(),
  enabled: z.boolean(),
  /**
   * Whether the identity can act now: enabled, with a responsible member who
   * is still a workspace owner or editor.
   */
  active: z.boolean(),
  version: Version,
  createdBy: z.string().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  autonomyPolicy: AgentAutonomyPolicy,
  grants: z.object({
    projects: z.array(
      z.object({ id: z.string(), access: z.enum(["read", "propose", "write"]) }),
    ),
    channels: z.array(z.string()),
    documentSpaces: z.array(z.string()),
    writableChannels: z.array(z.string()).optional(),
    writableDocumentSpaces: z.array(z.string()).optional(),
    briefs: z.boolean(),
  }),
});
export const AgentIdentityPage = z.object({
  rows: z.array(AgentIdentity),
  nextAfter: z.string().nullable(),
});

export const agentIdentityEvents = [
  defineEvent(
    "workspace.agent.changed",
    z.strictObject({
      agentId: z.string(),
      version: Version,
      change: z.enum([
        "registered",
        "updated",
        "enabled",
        "disabled",
        "reassigned",
        "grants",
        "policy",
      ]),
    }),
  ),
] as const;
