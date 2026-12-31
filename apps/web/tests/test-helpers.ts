import { and, eq, like } from "drizzle-orm";
import type { AppId } from "@owneverything/contracts";
import {
  coreSchema,
  createDb,
  setWorkspaceAppEnabled,
} from "@owneverything/core";
import {
  externalAppDeliveries,
  externalApps,
} from "@owneverything/mod-remote-plugins/schema";
import { authFixture as fixture } from "./auth-fixture.ts";

/**
 * Reset disposable rate-limit and workspace app enablement state before each
 * sequential auth Playwright test so specs remain completely order-independent.
 */
export async function resetAuthTestState(
  enableApps: readonly AppId[] = [],
): Promise<void> {
  const url = process.env["DATABASE_URL"];
  if (!url) throw new Error("A disposable DATABASE_URL is required");
  const connection = createDb(url);
  try {
    await connection.db.delete(coreSchema.rateLimit);
    await connection.db
      .delete(externalAppDeliveries)
      .where(eq(externalAppDeliveries.organizationId, fixture.organizationId));
    await connection.db
      .delete(externalApps)
      .where(eq(externalApps.organizationId, fixture.organizationId));
    await connection.db
      .delete(coreSchema.managedAgents)
      .where(
        and(
          eq(coreSchema.managedAgents.organizationId, fixture.organizationId),
          like(coreSchema.managedAgents.agentId, "external-app:%"),
        ),
      );
    await connection.db
      .update(coreSchema.workspaceUiPlugins)
      .set({ activeRevisionId: null })
      .where(eq(coreSchema.workspaceUiPlugins.organizationId, fixture.organizationId));
    await connection.db
      .delete(coreSchema.workspaceUiPlugins)
      .where(eq(coreSchema.workspaceUiPlugins.organizationId, fixture.organizationId));
    await connection.db
      .delete(coreSchema.workspaceUiPluginRevisionEvents)
      .where(
        eq(
          coreSchema.workspaceUiPluginRevisionEvents.organizationId,
          fixture.organizationId,
        ),
      );
    await connection.db
      .delete(coreSchema.workspaceCustomModules)
      .where(
        eq(
          coreSchema.workspaceCustomModules.organizationId,
          fixture.organizationId,
        ),
      );
    await connection.db
      .delete(coreSchema.workspaceApprovals)
      .where(eq(coreSchema.workspaceApprovals.organizationId, fixture.organizationId));
    await connection.db
      .delete(coreSchema.workspaceApps)
      .where(eq(coreSchema.workspaceApps.organizationId, fixture.organizationId));
    for (const appId of enableApps) {
      await setWorkspaceAppEnabled(
        connection.db,
        fixture.organizationId,
        appId,
        true,
      );
    }
  } finally {
    await connection.close();
  }
}
