import { createElement, useMemo } from "react";
import { useParams, useRouteContext } from "@tanstack/react-router";
import {
  PLUGIN_API_VERSION,
  type CustomModuleSummary,
} from "@owneverything/contracts";
import type { ModulePageProps, WebModule } from "@owneverything/core/web";
import type { HostRouteContext } from "./context.ts";
import { iconForCustomModule } from "./custom-module-icons.ts";
import { CustomModulePage } from "./custom-module-page.tsx";

export function CustomModuleRoutePage(props: ModulePageProps) {
  const { module = "" } = useParams({ strict: false });
  const { workspace } = useRouteContext({
    from: "__root__",
  }) as HostRouteContext;
  const summary = useMemo(
    () => workspace.customModules.find((entry) => entry.slug === module),
    [workspace.customModules, module],
  );
  if (!summary) return null;
  return createElement(CustomModulePage, { ...props, summary });
}

/**
 * Wraps a workspace's enabled declarative custom module (ADR 0081) into a
 * first-class `WebModule` so the shell rail, breadcrumbs, and `/$module` route
 * handle it identically to built-in apps.
 */
export function createCustomWebModule(summary: CustomModuleSummary): WebModule {
  const Icon = iconForCustomModule(summary.icon);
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
    component: CustomModuleRoutePage,
  };
}
