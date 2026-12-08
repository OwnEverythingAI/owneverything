import {
  ExternalAppPort,
  ExternalAppState,
  ExternalInboundWebhookPort,
  ExternalToolPort,
  PLUGIN_API_VERSION,
  RemotePluginRuntimePort,
  RemotePluginState,
  RemoteRunStatus,
  defineEvent,
  type EventDefinition,
  type PluginManifest,
} from "@owneverything/contracts";
import { z } from "zod";

export const RemotePluginChanged = defineEvent(
  "remote-plugins.plugin.changed",
  z.object({
    id: z.uuid(),
    name: z.string(),
    state: RemotePluginState.or(z.literal("removed")),
    version: z.number().int().positive(),
  }),
);
export const RemoteRunChanged = defineEvent(
  "remote-plugins.run.changed",
  z.object({
    id: z.uuid(),
    pluginId: z.uuid(),
    status: RemoteRunStatus,
    version: z.number().int().positive(),
  }),
);
export const ExternalAppChanged = defineEvent(
  "remote-plugins.app.changed",
  z.object({
    id: z.uuid(),
    slug: z.string(),
    state: ExternalAppState.or(z.literal("removed")),
    version: z.number().int().positive(),
  }),
);
export const events: readonly EventDefinition[] = [
  RemotePluginChanged,
  RemoteRunChanged,
  ExternalAppChanged,
];

/** The service actor of the remote plugin worker. */
export const REMOTE_PLUGINS_WORKER = "remote-plugins.worker";

export const manifest: PluginManifest = {
  name: "remote-plugins",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Reviewed remote plugin manifests, external apps (app.json), durable runs, and signed webhook delivery through a credentialed gateway.",
  entities: [],
  provides: [
    ExternalAppPort.key,
    ExternalToolPort.key,
    ExternalInboundWebhookPort.key,
  ],
  publishes: [
    RemotePluginChanged.type,
    RemoteRunChanged.type,
    ExternalAppChanged.type,
  ],
  subscribes: ["*"],
  actions: [
    "remote-plugins.overview.get",
    "remote-plugins.plugin.register",
    "remote-plugins.plugin.enable",
    "remote-plugins.plugin.disable",
    "remote-plugins.plugin.remove",
    "remote-plugins.run.create",
    "remote-plugins.run.list",
    "remote-plugins.run.get",
    "remote-plugins.run.cancel",
    "remote-plugins.run.reconcile",
    "remote-plugins.run.complete",
    "remote-plugins.worker.pending",
    "remote-plugins.worker.claim",
    "remote-plugins.worker.started",
    "remote-plugins.worker.status",
    "remote-plugins.worker.finish",
    "remote-plugins.app.worker.enqueueEvent",
    "remote-plugins.app.worker.claimDelivery",
    "remote-plugins.app.worker.finishDelivery",
  ],
  permissions: [
    "remote-plugins:read",
    "remote-plugins:manage",
    "remote-plugins:run",
    "remote-plugins:report",
  ],
};

/** Adapter plugins provide this port; see `./local`. */
export {
  ExternalAppPort,
  ExternalInboundWebhookPort,
  ExternalToolPort,
  RemotePluginRuntimePort,
};
