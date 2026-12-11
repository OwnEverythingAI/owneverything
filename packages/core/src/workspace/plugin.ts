import { and, eq, gt } from "drizzle-orm";
import { z } from "zod";
import {
  ListWorkspaceCompanies,
  ListWorkspaceMembers,
  WorkspaceCompany,
  WorkspaceMember,
} from "@owneverything/contracts";
import type { ActionContext } from "../actions/registry.ts";
import { companies } from "../db/records.ts";
import { memberships, user } from "../auth/schema.ts";
import type { ServerPlugin } from "../plugins/server.ts";
import { workspaceManifest } from "./manifest.ts";
import { requireWorkspaceMember } from "./members.ts";
import { registerAgentCredentialActions } from "./credentials.ts";
import { registerPersonalTokenActions } from "./personal-tokens.ts";
import { registerNotificationActions } from "./notifications.ts";
import { registerAgentIdentityActions } from "./registered-agents.ts";
import { registerAuditActions } from "./audit.ts";
import { registerAppCatalogActions } from "./apps.ts";
import { registerApprovalActions } from "./approvals.ts";
import { registerConnectionActions } from "./connections.ts";
import { registerExternalAppActions } from "./external-apps.ts";
import { registerExternalLinkActions } from "./external-links.ts";

/** People must still be members; service and agent principals are host-trusted. */
async function liveMember(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
}

/**
 * Core actions over shared entities (ADR 0014). Install it before modules so
 * Projects, Support, Documents, Messaging and customer plugins can invoke
 * `workspace.*` instead of re-implementing directory queries. It also owns
 * unified in-app notifications (ADR 0054) and the audit surface (ADR 0060).
 */
export const workspacePlugin: ServerPlugin = {
  manifest: workspaceManifest,
  install({ actions, bus, configurations, schedules, ports }) {
    actions.register("workspace", {
      name: "workspace.company.list",
      description:
        "List shared company names by ID for links and pickers; use after to paginate.",
      permission: "customer:read",
      mutation: false,
      riskTier: "read",
      input: ListWorkspaceCompanies,
      output: z.array(WorkspaceCompany),
      authorize: liveMember,
      handler: (input, ctx) =>
        ctx.tx
          .select({ id: companies.id, name: companies.name })
          .from(companies)
          .where(
            and(
              eq(companies.organizationId, ctx.organizationId),
              input.after ? gt(companies.id, input.after) : undefined,
            ),
          )
          .orderBy(companies.id)
          .limit(input.limit),
    });
    actions.register("workspace", {
      name: "workspace.member.list",
      description:
        "List current workspace member names by ID for assignment and sharing; use after to paginate.",
      permission: "member:read",
      mutation: false,
      riskTier: "read",
      // A member's AI client starts most work here (ADR 0076).
      agent: { alwaysLoad: true },
      input: ListWorkspaceMembers,
      output: z.array(WorkspaceMember),
      authorize: liveMember,
      handler: (input, ctx) =>
        ctx.tx
          .select({ id: user.id, name: user.name })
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
    registerAgentCredentialActions(actions, bus);
    registerPersonalTokenActions(actions, bus);
    registerNotificationActions(actions, bus);
    registerAgentIdentityActions(actions, bus);
    registerAuditActions({ actions, bus, configurations, schedules });
    registerAppCatalogActions(actions, bus);
    registerApprovalActions(actions, bus, ports);
    registerConnectionActions(actions, bus);
    registerExternalAppActions(actions, bus, ports);
    registerExternalLinkActions(actions);
  },
};
