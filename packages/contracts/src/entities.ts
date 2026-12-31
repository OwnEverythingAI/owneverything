import { z } from 'zod';

/** Shared entities owned by core. Modules reference these, they do not own them. */

export const Id = z.string().min(1);
export type Id = z.infer<typeof Id>;

export const Organization = z.object({
  id: Id,
  name: z.string().min(1),
  createdAt: z.iso.datetime(),
});
export type Organization = z.infer<typeof Organization>;

export const Person = z.object({
  id: Id,
  organizationId: Id,
  displayName: z.string().min(1),
  email: z.email().optional(),
});
export type Person = z.infer<typeof Person>;

/**
 * A customer of the organization running the platform. Populated by the CRM
 * module or by an adapter to an external CRM. Other modules depend on this,
 * never on the CRM module itself.
 */
export const Customer = z.object({
  id: Id,
  organizationId: Id,
  name: z.string().min(1),
  externalRefs: z.record(z.string(), z.string()).default({}),
});
export type Customer = z.infer<typeof Customer>;

/** Channel attribution when a member acts via a Personal AI Connection (ADR 0062). */
export const PersonalAiChannel = z.object({
  tokenId: Id,
  name: z.string().min(1).max(120),
  authMethod: z.enum(["token", "oauth"]),
});
export type PersonalAiChannel = z.infer<typeof PersonalAiChannel>;

/** Channel attribution when a member acts through a Runtime UI Plugin (ADR 0107). */
export const UiPluginChannel = z.object({
  pluginId: Id,
  revisionId: Id,
  contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type UiPluginChannel = z.infer<typeof UiPluginChannel>;

/** Who performed an action. Agents are first-class identities (ADR pending). */
export const Actor = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('user'),
    id: Id,
    /**
     * Present when a typed automation (ADR 0043) acts with this member's
     * current permissions. Events carrying it never trigger automations.
     */
    automation: z.object({ id: Id, revisionId: Id }).optional(),
    /** Present when a member acts through a Personal AI Connection (ADR 0062). */
    personalAi: PersonalAiChannel.optional(),
    /** Present when a member acts through an approved Runtime UI Plugin (ADR 0107). */
    uiPlugin: UiPluginChannel.optional(),
  }),
  z.object({ kind: z.literal('service'), id: Id }),
  z.object({ kind: z.literal('agent'), id: Id, runId: z.string().optional() }),
]);
export type Actor = z.infer<typeof Actor>;
