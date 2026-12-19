import { and, eq, sql } from "drizzle-orm";
import { hashPassword } from "better-auth/crypto";
import { z } from "zod";
import type { Db } from "../db/index.ts";
import { suspendGrantsForNonOwnerInTx } from "../workspace/grant-standing.ts";
import { account, memberships, session, user, workspaceSetup } from "./schema.ts";
import type { AuthConfig } from "./config.ts";

export const WorkspaceRole = z.enum(["owner", "editor", "viewer"]);
/** Operator-only functions: do not mount as unauthenticated HTTP endpoints. */
export async function setMembership(
  db: Db,
  organizationId: string,
  userId: string,
  role: z.infer<typeof WorkspaceRole> | null,
) {
  if (!organizationId || !userId)
    throw new Error("Organization and user IDs are required");
  if (role !== null) WorkspaceRole.parse(role);
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`team:${organizationId}`}, 0))`,
    );
    if (role === null)
      await tx
        .delete(memberships)
        .where(
          and(
            eq(memberships.organizationId, organizationId),
            eq(memberships.userId, userId),
          ),
        );
    else {
      await tx.insert(workspaceSetup).values({ organizationId }).onConflictDoNothing();
      await tx
        .insert(memberships)
        .values({ organizationId, userId, role })
        .onConflictDoUpdate({
          target: [memberships.organizationId, memberships.userId],
          set: { role, version: sql`${memberships.version} + 1` },
        });
    }
    await tx.delete(session).where(eq(session.userId, userId));
    if (role !== "owner") {
      await suspendGrantsForNonOwnerInTx(tx, organizationId, userId);
    }
  });
}
export async function resetLocalPassword(
  db: Db,
  userId: string,
  password: string,
) {
  z.string().min(12).max(128).parse(password);
  const hash = await hashPassword(password);
  await db.transaction(async (tx) => {
    const updated = await tx
      .update(account)
      .set({ password: hash, updatedAt: new Date() })
      .where(
        and(eq(account.userId, userId), eq(account.providerId, "credential")),
      )
      .returning({ id: account.id });
    if (!updated.length) {
      // A member who only ever signed in through company SSO or a hosting
      // console has no local credential yet; the operator may give them one.
      const [existing] = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.id, userId))
        .limit(1);
      if (!existing) throw new Error("No user with this ID");
      const now = new Date();
      await tx.insert(account).values({
        id: crypto.randomUUID(),
        userId,
        accountId: userId,
        providerId: "credential",
        password: hash,
        createdAt: now,
        updatedAt: now,
      });
    }
    await tx.delete(session).where(eq(session.userId, userId));
  });
}
export async function listUsers(db: Db) {
  return db
    .select({ id: user.id, name: user.name, email: user.email })
    .from(user);
}

/** Explicit operator binding for an existing user migrating to company SSO. */
export async function bindOidcIdentity(
  db: Db,
  config: AuthConfig,
  userId: string,
  subject: string,
) {
  if (config.mode === "local" || !config.oidc)
    throw new Error("Configure company OIDC before binding an identity");
  z.string().min(1).max(512).parse(subject);
  await db.transaction(async (tx) => {
    await tx.insert(account).values({
      id: crypto.randomUUID(),
      providerId: "company",
      accountId: JSON.stringify([config.oidc!.discoveryUrl, subject]),
      userId,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await tx.delete(session).where(eq(session.userId, userId));
  });
}
