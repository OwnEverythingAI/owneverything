import {
  outboundEvents,
  PLUGIN_API_VERSION,
  type EventDefinition,
  type PluginManifest,
} from "@owneverything/contracts";

export const OUTBOUND_WORKER_SERVICE = "outbound.worker";
export const OUTBOUND_TARGETING_SERVICE = "outbound.targeting";
export const OUTBOUND_REPLY_INGEST_SERVICE = "outbound.reply.ingest";
export const OUTBOUND_BATCH_SERVICE = "outbound.batch";
export const OUTBOUND_WEBHOOK_SERVICE = "outbound.webhook";

export const events: readonly EventDefinition[] = outboundEvents;
export { outboundEvents };

export const manifest: PluginManifest = {
  name: "outbound",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Approval-gated 1:1 outbound email sequences, multi-mailbox pacing, deliverability circuit breakers, and reply stop controls.",
  entities: ["customer", "person"],
  permissions: [
    "outbound:read",
    "outbound:write",
    "outbound:send",
    "outbound:manage",
    "outbound:run",
  ],
  actions: [
    "outbound.mailbox.register",
    "outbound.mailbox.update",
    "outbound.mailbox.get",
    "outbound.mailbox.list",
    "outbound.sequence.create",
    "outbound.sequence.update",
    "outbound.sequence.setStatus",
    "outbound.sequence.get",
    "outbound.sequence.list",
    "outbound.sequence.step.upsert",
    "outbound.sequence.step.delete",
    "outbound.sequence.approveTemplate",
    "outbound.sequence.enrollFromList",
    "outbound.sequence.enrollContacts",
    "outbound.sequence.prepareBatch",
    "outbound.enrollment.list",
    "outbound.enrollment.get",
    "outbound.enrollment.pause",
    "outbound.enrollment.resume",
    "outbound.enrollment.halt",
    "outbound.delivery.list",
    "outbound.delivery.linkApproval",
    "outbound.delivery.rejectApproval",
    "outbound.delivery.recordFeedback",
    "outbound.webhook.ingest",
    "outbound.step.send",
    "outbound.domainHealth.list",
    "outbound.domainHealth.resetCircuitBreaker",
    "outbound.reply.list",
    "outbound.reply.ingest",
    "outbound.reply.applyClassification",
  ],
  publishes: outboundEvents.map((event) => event.type),
  subscribes: [
    "inbox.message.received",
    "outbound.batch.prepared",
    "workspace.approval.resolved",
  ],
};
