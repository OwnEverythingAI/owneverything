import {
  AlertChange,
  AlertSeverity,
  AlertStatus,
  defineEvent,
  PLUGIN_API_VERSION,
  type PluginManifest,
} from "@owneverything/contracts";
import { z } from "zod";

/** The only actor that may call `ops.alert.ingest`. No browser role can hold it. */
export const OPS_ALERT_SERVICE = "ops.alerts";

/** Metadata only: never alert titles, text, labels or URLs. */
export const OpsAlertChanged = defineEvent(
  "ops.alert.changed",
  z.strictObject({
    id: z.uuid(),
    sourceId: z.uuid(),
    version: z.number().int().positive(),
    status: AlertStatus,
    severity: AlertSeverity,
    change: AlertChange,
  }),
);
export const OpsSourceChanged = defineEvent(
  "ops.source.changed",
  z.strictObject({
    id: z.uuid(),
    version: z.number().int().positive(),
    enabled: z.boolean(),
  }),
);
export const events = [OpsAlertChanged, OpsSourceChanged];
export const manifest: PluginManifest = {
  name: "ops",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Signed alert intake, deduplicated alert records and policy-driven Projects tasks and Support tickets.",
  entities: [],
  permissions: ["ops:read", "ops:write", "ops:configure", "ops:ingest"],
  actions: [
    "ops.source.create",
    "ops.source.update",
    "ops.source.rotateSecret",
    "ops.source.list",
    "ops.alert.ingest",
    "ops.alert.list",
    "ops.alert.get",
    "ops.alert.summary",
    "ops.alert.stats",
    "ops.alert.linkTicket",
    "ops.alert.linkTask",
    "ops.policy.ticket",
    "ops.policy.task",
  ],
  publishes: [OpsAlertChanged.type, OpsSourceChanged.type],
  subscribes: [],
};
