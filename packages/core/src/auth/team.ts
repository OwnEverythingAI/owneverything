import { createHash, randomUUID } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AcceptInvitation,
  ChangeMember,
  CreateInvitation,
  Invitation,
  TeamMember,
} from "@owneverything/contracts";
import { ActionError, type ActionContext } from "../actions/registry.ts";
import type { ServerPlugin } from "../plugins/server.ts";
import { account, invitations, memberships, session, user } from "./schema.ts";
import { suspendGrantsForNonOwnerInTx } from "../workspace/grant-standing.ts";
import { teamManifest } from "./team-manifest.ts";
import { hashPassword } from "better-auth/crypto";
export const tokenHash = (token: string) =>
  createHash("sha256").update(token).digest("hex");
const page = z.strictObject({
  after: z.string().optional(),
  limit: z.number().int().min(1).max(100).default(100),
});
export async function lockTeam(ctx: ActionContext) {
  await ctx.tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`team:${ctx.organizationId}`}, 0))`,
  );
}
export const teamPlugin: ServerPlugin = {
  manifest: teamManifest,
  install({ actions, bus }) {
    async function owner(_input: unknown, ctx: ActionContext) {
      // Serialize administration and recheck the role inside the transaction.
      // Read actions cannot acquire this lock; they still check live membership.
      const [row] = await ctx.tx
        .select()
        .from(memberships)
        .where(
          and(
            eq(memberships.organizationId, ctx.organizationId),
            eq(memberships.userId, ctx.actor.id),
          ),
        );
      if (ctx.actor.kind !== "user" || row?.role !== "owner")
        throw new ActionError(
          "FORBIDDEN",
          "Only workspace owners can manage team access",
        );
    }
    async function ownerWrite(input: unknown, ctx: ActionContext) {
      await lockTeam(ctx);
      await owner(input, ctx);
    }
    async function event(type: string, id: string, ctx: ActionContext) {
      await bus.publish(
        {
          id: randomUUID(),
          type,
          aggregateId: id,
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          occurredAt: new Date().toISOString(),
          payload: { id },
        },
        { tx: ctx.tx },
      );
    }
    actions.register("team", {
      name: "team.member.list",
      description: "List workspace members and roles",
      permission: "team:manage",
      mutation: false,
      riskTier: "read",
      agentInvocable: false,
      input: page,
      output: z.array(TeamMember),
      authorize: owner,
      handler: (input, ctx) =>
        ctx.tx
          .select({
            id: user.id,
            name: user.name,
            email: user.email,
            role: memberships.role,
            version: memberships.version,
          })
          .from(memberships)
          .innerJoin(user, eq(user.id, memberships.userId))
          .where(
            and(
              eq(memberships.organizationId, ctx.organizationId),
              input.after ? gt(user.id, input.after) : undefined,
            ),
          )
          .orderBy(user.id)
          .limit(input.limit),
    });
    actions.register("team", {
      name: "team.member.update",
      description:
        "Change role or revoke membership, preserving the last owner",
      permission: "team:manage",
      mutation: true,
      riskTier: "admin",
      input: ChangeMember,
      output: z.object({ id: z.string() }),
      authorize: ownerWrite,
      handler: async (input, ctx) => {
        const scope = and(
          eq(memberships.organizationId, ctx.organizationId),
          eq(memberships.userId, input.id),
        );
        const [old] = await ctx.tx.select().from(memberships).where(scope);
        if (!old || old.version !== input.expectedVersion)
          throw new ActionError(
            "CONFLICT",
            "Membership changed; refresh before saving",
          );
        if (old.role === "owner" && input.role !== "owner") {
          const owners = await ctx.tx
            .select()
            .from(memberships)
            .where(
              and(
                eq(memberships.organizationId, ctx.organizationId),
                eq(memberships.role, "owner"),
              ),
            );
          if (owners.length <= 1)
            throw new ActionError(
              "CONFLICT",
              "Add another owner before removing the last owner",
            );
        }
        if (input.role === null) await ctx.tx.delete(memberships).where(scope);
        else
          await ctx.tx
            .update(memberships)
            .set({ role: input.role, version: old.version + 1 })
            .where(scope);
        await ctx.tx.delete(session).where(eq(session.userId, input.id));
        if (input.role !== "owner") {
          await suspendGrantsForNonOwnerInTx(
            ctx.tx,
            ctx.organizationId,
            input.id,
          );
        }
        await event("team.membership.changed", input.id, ctx);
        return { id: input.id };
      },
    });
    actions.register("team", {
      name: "team.invitation.create",
      description: "Create a seven-day invitation; deliver the link yourself",
      permission: "team:manage",
      mutation: true,
      riskTier: "admin",
      automationCallable: false,
      governanceExcluded: true,
      input: CreateInvitation,
      output: Invitation,
      authorize: ownerWrite,
      handler: async (input, ctx) => {
        const [row] = await ctx.tx
          .insert(invitations)
          .values({
            id: randomUUID(),
            organizationId: ctx.organizationId,
            email: input.email,
            role: input.role,
            tokenHash: tokenHash(input.token),
            createdBy: ctx.actor.id,
            expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
          })
          .returning();
        await event("team.invitation.created", row!.id, ctx);
        return Invitation.parse(row);
      },
    });
    actions.register("team", {
      name: "team.invitation.list",
      description: "List invitations without their tokens",
      permission: "team:manage",
      mutation: false,
      riskTier: "read",
      agentInvocable: false,
      input: page,
      output: z.array(Invitation),
      authorize: owner,
      handler: async (input, ctx) =>
        (
          await ctx.tx
            .select()
            .from(invitations)
            .where(
              and(
                eq(invitations.organizationId, ctx.organizationId),
                input.after ? gt(invitations.id, input.after) : undefined,
              ),
            )
            .orderBy(invitations.id)
            .limit(input.limit)
        ).map((row) => Invitation.parse(row)),
    });
    actions.register("team", {
      name: "team.invitation.revoke",
      description: "Revoke a pending invitation",
      permission: "team:manage",
      mutation: true,
      riskTier: "admin",
      input: z.strictObject({
        id: z.uuid(),
        expectedVersion: z.number().int().positive(),
      }),
      output: Invitation,
      authorize: ownerWrite,
      handler: async (input, ctx) => {
        const [row] = await ctx.tx
          .update(invitations)
          .set({ status: "revoked", version: input.expectedVersion + 1 })
          .where(
            and(
              eq(invitations.organizationId, ctx.organizationId),
              eq(invitations.id, input.id),
              eq(invitations.version, input.expectedVersion),
              eq(invitations.status, "pending"),
            ),
          )
          .returning();
        if (!row)
          throw new ActionError("CONFLICT", "Invitation changed; refresh");
        await event("team.invitation.revoked", row.id, ctx);
        return Invitation.parse(row);
      },
    });
    actions.register("team", {
      name: "team.invitation.accept",
      description:
        "Trusted invitation transport only: accept for a verified session or create an invited local account",
      permission: "team:accept",
      mutation: true,
      riskTier: "admin",
      input: AcceptInvitation,
      output: z.object({ id: z.string() }),
      authorize: async (_input, ctx) => {
        await lockTeam(ctx);
        if (
          ctx.actor.kind !== "service" ||
          ctx.actor.id !== "invitation-acceptance"
        )
          throw new ActionError("FORBIDDEN", "Use the invitation endpoint");
      },
      handler: async (input, ctx) => {
        const [invite] = await ctx.tx
          .select()
          .from(invitations)
          .where(
            and(
              eq(invitations.organizationId, ctx.organizationId),
              eq(invitations.tokenHash, tokenHash(input.token)),
            ),
          );
        if (
          !invite ||
          invite.status !== "pending" ||
          invite.expiresAt <= new Date().toISOString() ||
          invite.email !== input.email
        )
          throw new ActionError(
            "INVALID_INPUT",
            "Invitation is invalid, expired, or no longer available",
          );
        let id = input.userId;
        if (id) {
          const [person] = await ctx.tx
            .select()
            .from(user)
            .where(eq(user.id, id));
          if (person?.email.toLowerCase() !== invite.email)
            throw new ActionError(
              "FORBIDDEN",
              "Sign in with the invited email address",
            );
        } else {
          if (!input.name || !input.password)
            throw new ActionError(
              "INVALID_INPUT",
              "Name and password are required",
            );
          const [existing] = await ctx.tx
            .select()
            .from(user)
            .where(sql`lower(${user.email}) = ${invite.email}`);
          if (existing)
            throw new ActionError(
              "CONFLICT",
              "An account already exists; sign in before accepting",
            );
          id = randomUUID();
          const now = new Date();
          await ctx.tx
            .insert(user)
            .values({
              id,
              name: input.name,
              email: invite.email,
              emailVerified: false,
              createdAt: now,
              updatedAt: now,
            });
          await ctx.tx
            .insert(account)
            .values({
              id: randomUUID(),
              userId: id,
              accountId: id,
              providerId: "credential",
              password: await hashPassword(input.password),
              createdAt: now,
              updatedAt: now,
            });
        }
        // Invitations never silently change an existing member's role.
        await ctx.tx
          .insert(memberships)
          .values({
            organizationId: ctx.organizationId,
            userId: id,
            role: invite.role,
          })
          .onConflictDoNothing();
        await ctx.tx
          .update(invitations)
          .set({ status: "accepted", version: invite.version + 1 })
          .where(eq(invitations.id, invite.id));
        await event("team.invitation.accepted", invite.id, ctx);
        return { id };
      },
    });
  },
};
