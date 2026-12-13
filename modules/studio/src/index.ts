import {
  PLUGIN_API_VERSION,
  type EventDefinition,
  type PluginManifest,
} from "@owneverything/contracts";
import { studioEvents } from "./contracts.ts";

export * from "./contracts.ts";
export const events: readonly EventDefinition[] = studioEvents;

export const manifest: PluginManifest = {
  name: "studio",
  version: "0.5.1",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Light Content Studio: memory-grounded multi-channel drafting, visual editorial calendar, UTM link builder, manual copy/export, and deliberate memory learning promotion.",
  entities: [],
  permissions: ["studio:read", "studio:write", "studio:promote"],
  actions: [
    "studio.campaign.create",
    "studio.campaign.update",
    "studio.campaign.get",
    "studio.campaign.list",
    "studio.draft.create",
    "studio.draft.update",
    "studio.draft.get",
    "studio.draft.list",
    "studio.calendar.list",
    "studio.draft.export",
    "studio.draft.markExported",
    "studio.utmLink.create",
    "studio.utmLink.update",
    "studio.utmLink.get",
    "studio.utmLink.list",
    "studio.utmLink.delete",
    "studio.learning.propose",
    "studio.learning.promote",
    "studio.learning.reject",
    "studio.learning.get",
    "studio.learning.list",
  ],
  publishes: studioEvents.map((event) => event.type),
  subscribes: [],
};
