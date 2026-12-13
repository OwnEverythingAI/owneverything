import {
  broadcastsEvents,
  PLUGIN_API_VERSION,
  type PluginManifest,
} from "@owneverything/contracts";

/** Service identity for the outbound broadcast delivery worker (`broadcasts:mail`). */
export const BROADCASTS_EMAIL_WORKER = "broadcasts.delivery.worker";

/** Service identity for the public RFC 8058 unsubscribe handler (`broadcasts:mail`). */
export const BROADCASTS_UNSUBSCRIBE_SERVICE = "broadcasts.unsubscribe";

/** Restricted service identity for CRM audience segmentation (`customer:read`, `person:read`). */
export const BROADCASTS_TARGETING_SERVICE = "broadcasts.targeting";

/** Service identity for inbound bounce/complaint webhook ingestion (`broadcasts:ingest`). */
export const BROADCASTS_WEBHOOK_SERVICE = "broadcasts.webhook";

/** Service identity for outbox-driven consent/suppression synchronization. */
export const BROADCASTS_CONSENT_SYNC_SERVICE = "broadcasts.consent.sync";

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
    "broadcasts:ingest",
  ],
  actions: [
    "broadcasts.sender.register",
    "broadcasts.sender.verifyDns",
    "broadcasts.sender.update",
    "broadcasts.sender.list",
    "broadcasts.audience.create",
    "broadcasts.audience.update",
    "broadcasts.audience.list",
    "broadcasts.audience.preview",
    "broadcasts.consent.record",
    "broadcasts.consent.revoke",
    "broadcasts.consent.list",
    "broadcasts.consent.syncCapture",
    "broadcasts.suppression.syncWorkspace",
    "broadcasts.campaign.list",
    "broadcasts.campaign.get",
    "broadcasts.campaign.create",
    "broadcasts.campaign.update",
    "broadcasts.campaign.previewAudience",
    "broadcasts.campaign.prepareAudience",
    "broadcasts.campaign.saveAudienceSnapshot",
    "broadcasts.campaign.schedule",
    "broadcasts.campaign.send",
    "broadcasts.campaign.pause",
    "broadcasts.campaign.resume",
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
    "broadcasts.delivery.claimBatch",
    "broadcasts.delivery.finishBatch",
    "broadcasts.webhook.ingest",
    "broadcasts.webhook.list",
  ],
  publishes: broadcastsEvents.map((event) => event.type),
  subscribes: ["capture.submission.confirmed", "workspace.suppression.added"],
};
