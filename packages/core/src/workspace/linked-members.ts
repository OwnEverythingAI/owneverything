import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { memberships } from "../auth/schema.ts";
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
 * whose `metadata.teamId` is the external team ID (for example recorded by an
 * OAuth callback). Two members claiming the same account resolves to
 * `ambiguous` and fails closed.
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

/** A current member and the one external account they linked in a team. */
export interface LinkedExternalAccount {
  userId: string;
  /** The member's role right now. */
  role: WorkspaceRole;
  /** The external user ID the member linked, for example a Slack member ID. */
  externalUserId: string;
}

/**
 * The reverse of `resolveLinkedMember`: every external account in one team
 * that resolves to exactly one current member, for addressing a member where
 * they linked an account (ADR 0063). It applies the same rules: only active
 * member-scoped connections count, an account claimed by more than one member
 * is left out, and so is a link whose owner is no longer a member.
 */
export async function linkedExternalAccounts(
  db: DbExecutor,
  organizationId: string,
  team: { provider: string; teamId: string },
): Promise<LinkedExternalAccount[]> {
  const links = await db
    .selectDistinct({
      userId: workspaceConnections.ownerUserId,
      externalUserId: workspaceConnections.externalAccountId,
    })
    .from(workspaceConnections)
    .where(
      and(
        eq(workspaceConnections.organizationId, organizationId),
        eq(workspaceConnections.provider, team.provider),
        eq(workspaceConnections.scope, "member"),
        eq(workspaceConnections.status, "active"),
        isNotNull(workspaceConnections.externalAccountId),
        isNotNull(workspaceConnections.ownerUserId),
        sql`${workspaceConnections.metadataJson} ->> 'teamId' = ${team.teamId}`,
      ),
    );
  const claimants = new Map<string, Set<string>>();
  for (const link of links) {
    const owners = claimants.get(link.externalUserId!) ?? new Set<string>();
    owners.add(link.userId!);
    claimants.set(link.externalUserId!, owners);
  }
  const unique = [...claimants]
    .filter(([, owners]) => owners.size === 1)
    .map(([externalUserId, owners]) => ({
      externalUserId,
      userId: [...owners][0]!,
    }));
  if (!unique.length) return [];
  const roles = new Map(
    (
      await db
        .select({ userId: memberships.userId, role: memberships.role })
        .from(memberships)
        .where(
          and(
            eq(memberships.organizationId, organizationId),
            inArray(memberships.userId, [
              ...new Set(unique.map((link) => link.userId)),
            ]),
          ),
        )
    ).map((row) => [row.userId, row.role]),
  );
  return unique
    .flatMap((link) => {
      const role = roles.get(link.userId);
      return role ? [{ ...link, role }] : [];
    })
    .sort((a, b) => a.externalUserId.localeCompare(b.externalUserId));
}
