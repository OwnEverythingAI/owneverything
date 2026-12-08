import { z } from "zod";
export const TeamRole = z.enum(["owner", "editor", "viewer"]);
export const TeamMember = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  role: TeamRole,
  version: z.number().int(),
});
export const Invitation = z.object({
  id: z.uuid(),
  email: z.string(),
  role: TeamRole,
  version: z.number().int(),
  expiresAt: z.string(),
  status: z.enum(["pending", "accepted", "revoked"]),
});
export const InviteToken = z.string().regex(/^[a-f0-9]{64}$/);
export const CreateInvitation = z.strictObject({
  email: z
    .email()
    .max(254)
    .transform((v) => v.toLowerCase()),
  role: TeamRole,
  token: InviteToken,
});
export const ChangeMember = z.strictObject({
  id: z.string().min(1).max(200),
  role: TeamRole.nullable(),
  expectedVersion: z.number().int().positive(),
});
export const AcceptInvitation = z.strictObject({
  token: InviteToken,
  email: z.email().transform((v) => v.toLowerCase()),
  userId: z.string().optional(),
  name: z.string().trim().min(1).max(100).optional(),
  password: z.string().min(12).max(128).optional(),
});
