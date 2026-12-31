import { agentCredentials, managedAgents, managedAgentGrants, runCredentials } from "../workspace/agent-schema.ts";
import { mcpOauthClients, mcpOauthCodes, personalMcpTokens } from "../workspace/personal-token-schema.ts";
import { workspaceApps } from "../workspace/app-schema.ts";
import {
  workspaceCustomModules,
  workspaceCustomRecords,
} from "../workspace/custom-module-schema.ts";
import {
  workspaceUiPlugins,
  workspaceUiPluginRevisions,
  workspaceUiPluginRevisionEvents,
} from "../workspace/ui-plugin-schema.ts";
import {
  workspaceApprovalRuntimeState,
  workspaceApprovals,
  workspaceGrantState,
} from "../workspace/approval-schema.ts";
import { workspaceConnections } from "../workspace/connection-schema.ts";
import {
  emailBarrierClears,
  emailDispatches,
  emailSenders,
} from "../workspace/email-dispatch-schema.ts";
import { workspaceEmailConnections } from "../workspace/email-connection-schema.ts";
import { workspaceExternalLinks } from "../workspace/external-links-schema.ts";
import { notificationPreferences, workspaceNotifications } from "../workspace/notification-schema.ts";
import { workspaceNotificationDeliveries } from "../workspace/notification-delivery-schema.ts";
import {
  contactSuppressions,
  sendBarrierResolutions,
  workspaceReplayedSuppressions,
  workspaceSuppressionMirrors,
} from "../workspace/suppression-schema.ts";
import { configurationRevisions } from "../configuration/schema.ts";
import { companies, contacts, actionReceipts, actionFailures } from "./records.ts";
import { authSchema, memberships, invitations, workspaceSetup } from "../auth/schema.ts";
import { sql } from "drizzle-orm";
import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

/**
 * Core-owned tables. Modules export their own schemas from their packages and
 * the app composes them (ADR 0006).
 */

const pending = sql`delivered_at is null and dead_lettered_at is null`;

/** Transactional outbox (ADR 0004). One row per event. */
export const outbox = pgTable(
  "outbox",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    aggregateId: text("aggregate_id").notNull(),
    type: text("type").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    actor: jsonb("actor").notNull(),
    payload: jsonb("payload"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    deadLetteredAt: timestamp("dead_lettered_at", { withTimezone: true }),
    lastError: text("last_error"),
  },
  (t) => [
    index("outbox_pending_idx").on(t.nextAttemptAt).where(pending),
    index("outbox_aggregate_idx").on(t.aggregateId, t.occurredAt),
    index("outbox_organization_occurred_idx").on(t.organizationId, t.occurredAt),
  ],
);

export { workspaceExternalLinks };

export const coreSchema = {
  workspaceApps,
  workspaceCustomModules,
  workspaceCustomRecords,
  workspaceUiPlugins,
  workspaceUiPluginRevisions,
  workspaceUiPluginRevisionEvents,
  workspaceApprovals,
  workspaceApprovalRuntimeState,
  workspaceGrantState,
  workspaceConnections,
  workspaceExternalLinks,
  contactSuppressions,
  emailSenders,
  emailDispatches,
  emailBarrierClears,
  workspaceEmailConnections,
  workspaceNotifications,
  notificationPreferences,
  workspaceNotificationDeliveries,
  sendBarrierResolutions,
  workspaceReplayedSuppressions,
  workspaceSuppressionMirrors,
  managedAgents,
  managedAgentGrants,
  agentCredentials,
  runCredentials,
  personalMcpTokens,
  mcpOauthClients,
  mcpOauthCodes,
  configurationRevisions,
  outbox,
  companies,
  contacts,
  actionReceipts,
  actionFailures,
  ...authSchema,
  memberships,
  invitations,
  workspaceSetup,
};
