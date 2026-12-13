import {
  broadcastsEvents,
  PLUGIN_API_VERSION,
  type PluginManifest,
} from "@owneverything/contracts";

/** Service identity for the outbound broadcast delivery worker (`broadcasts:mail`). */
export const BROADCASTS_EMAIL_WORKER = "broadcasts.delivery.worker";

/** Service identity for the public RFC 8058 unsubscribe handler (`broadcasts:mail`). */
export const BROADCASTS_UNSUBSCRIBE_SERVICE = "broadcasts.unsubscribe";

export const events = broadcastsEvents;

export const manifest: PluginManifest = {
  name: "broadcasts",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Audience email campaigns, scheduled delivery, suppression lists, and one-click unsubscribe.",
  entities: ["person"],
  permissions: [
    "broadcasts:read",
    "broadcasts:write",
    "broadcasts:send",
    "broadcasts:manage",
    "broadcasts:mail",
  ],
  actions: [
    "broadcasts.campaign.list",
    "broadcasts.campaign.get",
    "broadcasts.campaign.create",
    "broadcasts.campaign.update",
    "broadcasts.campaign.previewAudience",
    "broadcasts.campaign.schedule",
    "broadcasts.campaign.send",
    "broadcasts.campaign.pause",
    "broadcasts.campaign.cancel",
    "broadcasts.delivery.list",
    "broadcasts.suppression.list",
    "broadcasts.suppression.add",
    "broadcasts.suppression.remove",
    "broadcasts.suppression.unsubscribePublic",
    "broadcasts.delivery.pending",
    "broadcasts.delivery.claim",
    "broadcasts.delivery.authorize",
    "broadcasts.delivery.finish",
  ],
  publishes: broadcastsEvents.map((event) => event.type),
  subscribes: [],
};
