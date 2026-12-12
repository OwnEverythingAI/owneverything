import { createElement } from "react";
import {
  PLUGIN_API_VERSION,
  type CustomModuleSummary,
} from "@owneverything/contracts";
import type { ModulePageProps, WebModule } from "@owneverything/core/web";
import { iconForCustomModule } from "./custom-module-icons.ts";
import { CustomModulePage } from "./custom-module-page.tsx";

/**
 * Wraps a workspace's enabled declarative custom module (ADR 0081) into a
 * first-class `WebModule` so the shell rail, breadcrumbs, and `/$module` route
 * handle it identically to built-in apps.
 */
export function createCustomWebModule(summary: CustomModuleSummary): WebModule {
  const Icon = iconForCustomModule(summary.icon);
  const Component = (props: ModulePageProps) =>
    createElement(CustomModulePage, { ...props, summary });
  Component.displayName = `CustomModule(${summary.slug})`;
  return {
    manifest: {
      name: summary.slug,
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      description: summary.description,
      entities: [],
      permissions: ["custom-module:read", "custom-module:write"],
      publishes: [],
      subscribes: [],
      actions: [],
    },
    title: summary.name,
    description: summary.description,
    icon: Icon,
    viewLabel: summary.name,
    layout: "workspace",
    component: Component,
  };
}
