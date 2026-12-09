import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { DbExecutor } from "../db/index.ts";
import { workspaceConnections } from "./connection-schema.ts";
import { workspaceRole, type WorkspaceRole } from "./members.ts";

/**
 * An account on an external chat service, as that service identifies it on a
 * signed request: for Slack, the team ID and the user ID.
 */
export interface ExternalChatIdentity {
  /** Connection provider key, for example `slack`. */
  provider: string;
  teamId: string;
  userId: string;
}

export type LinkedMemberResolution =
  | {
      status: "linked";
      userId: string;
      /** The member's role right now, never a role remembered by the link. */
      role: WorkspaceRole;
    }
  /** No member has linked this external account. */
  | { status: "unlinked" }
  /** More than one member claims this external account; nobody may act as it. */
  | { status: "ambiguous" }
  /** The linking user no longer belongs to the workspace. */
  | { status: "not_member" };

/**
 * Resolves an external chat account to the workspace member who linked it
 * (ADR 0063). The link is that member's own active `member`-scoped connection
 * for the provider, whose `externalAccountId` is the external user ID and
 * whose `metadata.teamId` is the external team ID. A member can only create a
 * link for themselves, so claiming someone else's external account never
 * grants more than the claimant already has; two members claiming the same
 * account resolves to `ambiguous` and fails closed.
 *
 * The role is read from current membership on every call. Callers build the
 * principal from that role and the host's role map; nothing is cached.
 */
export async function resolveLinkedMember(
  db: DbExecutor,
  organizationId: string,
  identity: ExternalChatIdentity,
): Promise<LinkedMemberResolution> {
  const owners = await db
    .selectDistinct({ userId: workspaceConnections.ownerUserId })
    .from(workspaceConnections)
    .where(
      and(
        eq(workspaceConnections.organizationId, organizationId),
        eq(workspaceConnections.provider, identity.provider),
        eq(workspaceConnections.scope, "member"),
        eq(workspaceConnections.status, "active"),
        eq(workspaceConnections.externalAccountId, identity.userId),
        isNotNull(workspaceConnections.ownerUserId),
        sql`${workspaceConnections.metadataJson} ->> 'teamId' = ${identity.teamId}`,
      ),
    )
    // Two distinct members is already ambiguous; more change nothing.
    .limit(2);
  if (owners.length === 0) return { status: "unlinked" };
  if (owners.length > 1) return { status: "ambiguous" };
  const userId = owners[0]!.userId!;
  const role = await workspaceRole(db, organizationId, userId);
  if (!role) return { status: "not_member" };
  return { status: "linked", userId, role };
}
