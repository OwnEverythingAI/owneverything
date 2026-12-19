import { and, eq, sql } from "drizzle-orm";
import { configurationRevisions } from "../configuration/schema.ts";
import type { DbExecutor } from "../db/index.ts";
import {
  APPROVAL_POLICY_KEY,
  loadApprovalPolicyStrict,
} from "./approval-policy.ts";
import {
  workspaceApprovalRuntimeState,
  workspaceGrantState,
} from "./approval-schema.ts";

/**
 * Suspends every Trust Grant created by `userId` whenever they no longer hold
 * `owner` standing. Serializes under the workspace runtime-state lock when an
 * approval policy exists so concurrent `policy.publish` calls cannot race.
 */
export async function suspendGrantsForNonOwnerInTx(
  tx: DbExecutor,
  organizationId: string,
  userId: string,
  explicitNow?: Date,
): Promise<number> {
  const [hasPolicy] = await tx
    .select({ id: configurationRevisions.organizationId })
    .from(configurationRevisions)
    .where(
      and(
        eq(configurationRevisions.organizationId, organizationId),
        eq(configurationRevisions.key, APPROVAL_POLICY_KEY),
      ),
    )
    .limit(1);
  if (!hasPolicy) return 0;

  await tx
    .insert(workspaceApprovalRuntimeState)
    .values({ organizationId })
    .onConflictDoNothing();
  await tx
    .select({ organizationId: workspaceApprovalRuntimeState.organizationId })
    .from(workspaceApprovalRuntimeState)
    .where(eq(workspaceApprovalRuntimeState.organizationId, organizationId))
    .for("update");

  const { content: policy } = await loadApprovalPolicyStrict(tx, organizationId);
  const ownedGrantIds = policy.trustGrants
    .filter((g) => g.createdByUserId === userId)
    .map((g) => g.id);
  if (ownedGrantIds.length === 0) return 0;

  let dbNow = explicitNow;
  if (!dbNow) {
    const [row] = await tx.execute(sql`select clock_timestamp() as now`);
    const raw = row?.["now"];
    dbNow = raw instanceof Date ? raw : new Date(String(raw));
  }

  let suspended = 0;
  for (const grantId of ownedGrantIds) {
    await tx
      .insert(workspaceGrantState)
      .values({ organizationId, grantId, updatedAt: dbNow })
      .onConflictDoNothing();
    const [locked] = await tx
      .select()
      .from(workspaceGrantState)
      .where(
        and(
          eq(workspaceGrantState.organizationId, organizationId),
          eq(workspaceGrantState.grantId, grantId),
        ),
      )
      .for("update");
    if (locked && locked.pausedAt === null) {
      await tx
        .update(workspaceGrantState)
        .set({
          pausedAt: dbNow,
          pauseReason: "grantor_standing_lost",
          revocationGeneration: locked.revocationGeneration + 1,
          updatedAt: dbNow,
        })
        .where(
          and(
            eq(workspaceGrantState.organizationId, organizationId),
            eq(workspaceGrantState.grantId, grantId),
          ),
        );
      suspended += 1;
    }
  }
  return suspended;
}
