import {
  AutomationApprovalPort,
  ScheduleStandingPort,
  defineEvent,
  PLUGIN_API_VERSION,
  type PluginManifest,
} from "@owneverything/contracts";
import { z } from "zod";

/** Published by core's configuration store for every automations revision. */
export const AutomationsConfigurationPublished = defineEvent(
  "automations.configuration.published",
  z.strictObject({
    key: z.string(),
    revisionId: z.uuid(),
    schemaVersion: z.number().int().positive(),
  }),
);
export const events = [AutomationsConfigurationPublished];
export const serviceId = "automations";
export const manifest: PluginManifest = {
  name: "automations",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Typed event-to-action rules published as configuration and run by the outbox worker.",
  entities: [],
  permissions: [
    "automations:read",
    "automations:paired",
    "configuration:publish",
    "automations:run",
  ],
  actions: [
    "automations.configuration.get",
    "automations.configuration.preview",
    "automations.configuration.publish",
    "automations.configuration.revert",
    "automations.catalog",
    "automations.event.list",
    "automations.action.search",
    "automations.automation.list",
    "automations.automation.create",
    "automations.automation.update",
    "automations.automation.delete",
    "automations.run.list",
    "automations.dispatch.match",
    "automations.run.record",
    "automations.schedule.list",
    "automations.schedule.create",
    "automations.schedule.update",
    "automations.schedule.pause",
    "automations.schedule.resume",
    "automations.schedule.trigger",
    "automations.schedule.delete",
    "automations.schedule.runs",
    "automations.schedule.claimPaired",
    "automations.schedule.renewPairedLease",
    "automations.schedule.reportPaired",
    "automations.schedule.dispatch",
    "automations.schedule.sweep",
  ],
  publishes: [AutomationsConfigurationPublished.type],
  provides: [AutomationApprovalPort.key, ScheduleStandingPort.key],
  // Subscriptions follow published configuration over the typed events the
  // composition supplies (see createAutomationsPlugin), not a fixed list.
  subscribes: [],
};
