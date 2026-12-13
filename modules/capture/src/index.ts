import {
  captureEvents,
  PLUGIN_API_VERSION,
  type EventDefinition,
  type PluginManifest,
} from "@owneverything/contracts";

export const CAPTURE_PUBLIC_FORM_SERVICE = "capture.public.form";
export const CAPTURE_PUBLIC_CONFIRM_SERVICE = "capture.public.confirm";
export const CAPTURE_DOI_WORKER_SERVICE = "capture.doi.worker";
export const CAPTURE_CRM_INGEST_SERVICE = "capture.crm.ingest";

export const events: readonly EventDefinition[] = captureEvents;
export { captureEvents };

export const manifest: PluginManifest = {
  name: "capture",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Public lead capture forms, anti-bombing double opt-in verification, UTM attribution, and idempotent CRM ingestion.",
  entities: [],
  permissions: [
    "capture:read",
    "capture:write",
    "capture:ingest",
    "capture:confirm",
  ],
  actions: [
    "capture.form.create",
    "capture.form.update",
    "capture.form.get",
    "capture.form.list",
    "capture.public.form.get",
    "capture.public.submit",
    "capture.public.confirm",
    "capture.submission.list",
    "capture.submission.get",
    "capture.submission.getForSync",
    "capture.submission.recordSync",
    "capture.submission.retryCrmSync",
    "capture.attribution.list",
    "capture.doi.claim",
    "capture.doi.finish",
  ],
  publishes: captureEvents.map((event) => event.type),
  subscribes: [
    "capture.submission.received",
    "capture.submission.confirmed",
  ],
};
