import { and, eq, gt, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ListWorkspaceCompanies,
  ListWorkspaceMembers,
  NotificationDeliveryPort,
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
import {
  notificationDeliveryPrincipal,
  registerNotificationDeliveryActions,
  runNotificationDeliveryOnce,
} from "./notification-deliveries.ts";
import { workspaceNotificationDeliveries } from "./notification-delivery-schema.ts";
import { registerAgentIdentityActions } from "./registered-agents.ts";
import { registerAuditActions } from "./audit.ts";
import { registerAppCatalogActions } from "./apps.ts";
import { registerCustomModuleActions } from "./custom-modules.ts";
import { registerApprovalActions } from "./approvals.ts";
import { registerConnectionActions } from "./connections.ts";
import { registerExternalAppActions } from "./external-apps.ts";
import { registerExternalLinkActions } from "./external-links.ts";
import { registerSuppressionActions } from "./suppressions.ts";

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
  install({ actions, bus, configurations, schedules, ports, execute, workers, prompts }) {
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
    registerCustomModuleActions(actions, bus, prompts);
    registerApprovalActions(actions, bus, ports);
    registerConnectionActions(actions, bus);
    registerExternalAppActions(actions, bus, ports);
    registerExternalLinkActions(actions);
    registerSuppressionActions(actions, ports);

    // Out-of-app alerts for pending approvals (ADR 0063). The subscriber only
    // queues; the worker loop below makes the provider call. Without a
    // `notifications.delivery` adapter nothing is queued.
    registerNotificationDeliveryActions(actions, bus, ports);
    bus.subscribe<{ approvalId: string }>(
      "workspace.approval.requested",
      async (event) => {
        if (!ports.get(NotificationDeliveryPort)) return;
        await execute(
          "workspace.notificationDelivery.enqueue",
          { kind: "approval-requested", subjectId: event.payload.approvalId },
          notificationDeliveryPrincipal(event.organizationId),
          // One key per event: a redelivered event replays its recorded result.
          `notification-delivery:${event.id}`,
        );
      },
    );
    workers?.register(workspaceManifest.name, {
      id: "notification-delivery",
      description:
        "Deliver queued out-of-app alerts, such as approval cards, through the notifications.delivery adapter.",
      // A card a few seconds late is fine; an idle workspace is polled gently.
      idleIntervalMs: 5000,
      busyIntervalMs: 250,
      readiness({ ports }) {
        return ports.get(NotificationDeliveryPort)
          ? { ready: true }
          : {
              ready: false,
              reason: "No notifications.delivery adapter is installed",
            };
      },
      async nextWakeAt({ db, organizationId, ports }) {
        if (!ports.get(NotificationDeliveryPort)) return null;
        const [queued] = await db
          .select({
            nextAt: sql<Date | string | null>`min(${workspaceNotificationDeliveries.nextAttemptAt})`,
          })
          .from(workspaceNotificationDeliveries)
          .where(
            and(
              eq(workspaceNotificationDeliveries.organizationId, organizationId),
              eq(workspaceNotificationDeliveries.status, "queued"),
            ),
          );
        const [sending] = await db
          .select({
            nextLease: sql<Date | string | null>`min(${workspaceNotificationDeliveries.leaseExpiresAt})`,
          })
          .from(workspaceNotificationDeliveries)
          .where(
            and(
              eq(workspaceNotificationDeliveries.organizationId, organizationId),
              eq(workspaceNotificationDeliveries.status, "sending"),
              isNotNull(workspaceNotificationDeliveries.leaseExpiresAt),
            ),
          );
        const candidates = [queued?.nextAt, sending?.nextLease]
          .map((value) => {
            if (!value) return null;
            const date = value instanceof Date ? value : new Date(value);
            return Number.isNaN(date.getTime()) ? null : date;
          })
          .filter((date): date is Date => date !== null);
        if (candidates.length === 0) return null;
        return new Date(Math.min(...candidates.map((date) => date.getTime())));
      },
      runOnce({ db, runtime, ports, organizationId, signal }) {
        return runNotificationDeliveryOnce(
          { db, runtime, ports },
          organizationId,
          { signal },
        );
      },
    });
  },
};
