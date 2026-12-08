import { and, eq } from "drizzle-orm";
import {
  APP_CATALOG,
  appIdForPlugin,
  getAppCatalogEntry,
  type AppCatalogEntry,
  type AppId,
} from "@owneverything/contracts";
import type { DbExecutor } from "../db/index.ts";
import { workspaceApps } from "./app-schema.ts";

function resolveCatalogEntry(appIdOrPlugin: string): AppCatalogEntry | null {
  const direct = getAppCatalogEntry(appIdOrPlugin);
  if (direct) return direct;
  const mapped = appIdForPlugin(appIdOrPlugin);
  return mapped ? (getAppCatalogEntry(mapped) ?? null) : null;
}

/**
 * Checks whether a plugin or catalog app is enabled for `organizationId`.
 * Core plugins and custom non-catalog plugins always return `true`.
 */
export async function isAppEnabled(
  db: DbExecutor,
  organizationId: string,
  appIdOrPlugin: string,
): Promise<boolean> {
  const entry = resolveCatalogEntry(appIdOrPlugin);
  if (!entry) return true;
  const [row] = await db
    .select({ enabled: workspaceApps.enabled })
    .from(workspaceApps)
    .where(
      and(
        eq(workspaceApps.organizationId, organizationId),
        eq(workspaceApps.appId, entry.id),
      ),
    )
    .limit(1);
  return row ? row.enabled : entry.defaultEnabled;
}

/**
 * Lists all enabled catalog/starter app IDs for `organizationId`, falling back
 * to `APP_CATALOG` defaults for apps with no persisted override row.
 */
export async function listEnabledAppIds(
  db: DbExecutor,
  organizationId: string,
): Promise<AppId[]> {
  const rows = await db
    .select({
      appId: workspaceApps.appId,
      enabled: workspaceApps.enabled,
    })
    .from(workspaceApps)
    .where(eq(workspaceApps.organizationId, organizationId));
  const overrides = new Map<string, boolean>(
    rows.map((row) => [row.appId, row.enabled]),
  );
  return APP_CATALOG.filter(
    (entry) => overrides.get(entry.id) ?? entry.defaultEnabled,
  ).map((entry) => entry.id);
}
