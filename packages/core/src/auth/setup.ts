import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db, DbExecutor } from "../db/index.ts";
import { ActionError } from "../actions/registry.ts";
import type { AuthConfig } from "./config.ts";
import { account, memberships, user, workspaceSetup } from "./schema.ts";

const setupInput = z.strictObject({
  code: z
    .string()
    .trim()
    .regex(/^[a-fA-F0-9]{64}$/)
    .transform((value) => value.toLowerCase()),
  name: z.string().trim().min(1).max(100),
  email: z.email().max(254).transform((value) => value.toLowerCase()),
  password: z.string().min(12).max(128),
});

export function parseWorkspaceSetupInput(body: unknown) {
  return setupInput.parse(body);
}

/** Stable across restarts/replicas; never send this value in a browser response. */
export function workspaceSetupCode(config: AuthConfig) {
  return createHmac("sha256", config.secret)
    .update(JSON.stringify(["owneverything:first-owner:v1", config.organizationId]))
    .digest("hex");
}

export async function workspaceSetupAvailable(db: DbExecutor, config: AuthConfig) {
  if (config.mode === "oidc") return false;
  const [completed] = await db.select().from(workspaceSetup)
    .where(eq(workspaceSetup.organizationId, config.organizationId)).limit(1);
  if (completed) return false;
  const [member] = await db.select({ id: memberships.userId }).from(memberships)
    .where(eq(memberships.organizationId, config.organizationId)).limit(1);
  return !member;
}

/** Identity bootstrap: credential, owner membership and permanent closure commit together. */
export async function completeWorkspaceSetup(db: Db, config: AuthConfig, body: unknown) {
  const input = setupInput.parse(body);
  if (config.mode === "oidc")
    throw new ActionError("FORBIDDEN", "Local account setup is disabled by company policy");
  if (!timingSafeEqual(Buffer.from(input.code), Buffer.from(workspaceSetupCode(config))))
    throw new ActionError("FORBIDDEN", "Invalid setup code. Check the server logs.");
  return db.transaction(async (tx) => {
    // Same lock as CLI and browser membership administration.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`team:${config.organizationId}`}, 0))`);
    if (!(await workspaceSetupAvailable(tx, config)))
      throw new ActionError("CONFLICT", "Workspace setup is already complete. Sign in instead.");
    const [existing] = await tx.select({ id: user.id }).from(user)
      .where(sql`lower(${user.email}) = ${input.email}`).limit(1);
    if (existing)
      throw new ActionError("CONFLICT", "That account already exists. Use another email or ask the operator to grant access.");
    const id = randomUUID();
    const now = new Date();
    await tx.insert(user).values({
      id, name: input.name, email: input.email, emailVerified: false,
      createdAt: now, updatedAt: now,
    });
    await tx.insert(account).values({
      id: randomUUID(), userId: id, accountId: id, providerId: "credential",
      password: await hashPassword(input.password), createdAt: now, updatedAt: now,
    });
    await tx.insert(memberships).values({ organizationId: config.organizationId, userId: id, role: "owner" });
    await tx.insert(workspaceSetup).values({ organizationId: config.organizationId });
    // Sign-in remains the normal auth flow; no provisioning session or secrets returned.
    return { id };
  });
}
