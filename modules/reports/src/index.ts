import { PLUGIN_API_VERSION, type PluginManifest } from "@owneverything/contracts";

/** Reports own no storage and publish no events (ADR 0055). */
export const manifest: PluginManifest = {
  name: "reports",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Read-only operating reports computed on request from other modules' authorized read actions.",
  entities: [],
  permissions: ["reports:read"],
  actions: [
    "reports.catalog",
    "reports.report.get",
    "reports.report.export",
    "reports.headlines",
  ],
  publishes: [],
  subscribes: [],
};
