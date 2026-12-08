import { z } from "zod";

/**
 * The plugin manifest (ADR 0003). Modules that ship in the box and customer
 * plugins use the same manifest. `apiVersion` is the semver range of the
 * plugin API the plugin was built against.
 */
export const PluginManifest = z.object({
  /** Unique, lowercase, dash-separated. Doubles as the event type prefix. */
  name: z.string().regex(/^[a-z][a-z0-9-]*$/),
  version: z.string(),
  apiVersion: z.string().describe("semver range of the plugin API"),
  description: z.string().optional(),
  /** Shared entities this plugin reads or extends. */
  entities: z.array(z.enum(["organization", "person", "customer"])).default([]),
  /** Event types this plugin publishes. Must be prefixed with its own name. */
  publishes: z.array(z.string()).default([]),
  /** Event types this plugin subscribes to. */
  subscribes: z.array(z.string()).default([]),
  /** Actions this plugin exposes for other plugins and agents to invoke. */
  actions: z.array(z.string()).default([]),
  /** Permissions the plugin requires. Granted at install time. */
  permissions: z.array(z.string()).default([]),
  /** Capability ports this plugin provides adapters for (ADR 0023). */
  provides: z.array(z.string()).optional(),
});
export type PluginManifest = z.infer<typeof PluginManifest>;

/** Current plugin API version. Bump the breaking boundary (minor before 1.0) when an extension point changes incompatibly. */
export const PLUGIN_API_VERSION = "0.5.0";
