import { and, eq, like } from "drizzle-orm";
import { coreSchema, setWorkspaceAppEnabled } from "@owneverything/core";
import {
  externalAppDeliveries,
  externalApps,
} from "@owneverything/mod-remote-plugins/schema";
import { createAuth } from "@owneverything/core/auth";
import {
  listUsers,
  resetLocalPassword,
  setMembership,
} from "@owneverything/core/auth/admin";
import { createPlatform } from "../src/server/platform.ts";
import { authFixture as fixture } from "./auth-fixture.ts";

if (!process.env["DATABASE_URL"])
  throw new Error("Auth browser tests require a disposable DATABASE_URL");
const platform = createPlatform(process.env["DATABASE_URL"]);
try {
  await platform.migrate();
  // Each disposable browser run begins with the built-in onboarding default.
  // The settings test publishes revisions; leaving them active would change the
  // CRM handoff assertions on the next run of this same fixture database.
  await platform.db
    .delete(coreSchema.configurationRevisions)
    .where(
      and(
        eq(
          coreSchema.configurationRevisions.organizationId,
          fixture.organizationId,
        ),
        eq(
          coreSchema.configurationRevisions.key,
          "projects.onboarding.template",
        ),
      ),
    );
  // Clear stale outbox rows left by earlier unit/integration suites on this
  // shared disposable DB so the auth web server does not drain unrelated events
  // during startup.
  await platform.db.delete(coreSchema.outbox);
  await platform.db
    .delete(externalAppDeliveries)
    .where(eq(externalAppDeliveries.organizationId, fixture.organizationId));
  await platform.db
    .delete(externalApps)
    .where(eq(externalApps.organizationId, fixture.organizationId));
  await platform.db
    .delete(coreSchema.managedAgents)
    .where(
      and(
        eq(coreSchema.managedAgents.organizationId, fixture.organizationId),
        like(coreSchema.managedAgents.agentId, "external-app:%"),
      ),
    );
  await platform.db
    .delete(coreSchema.workspaceApprovals)
    .where(eq(coreSchema.workspaceApprovals.organizationId, fixture.organizationId));
  await platform.db
    .delete(coreSchema.workspaceApps)
    .where(eq(coreSchema.workspaceApps.organizationId, fixture.organizationId));
  const auth = createAuth(
    platform.db,
    {
      mode: "local",
      baseURL: fixture.origin,
      secret: fixture.secret,
      organizationId: fixture.organizationId,
    },
    { provisioning: true },
  );
  for (const [email, role] of [
    [fixture.ownerEmail, "owner"],
    [fixture.editorEmail, "editor"],
    [fixture.viewerEmail, "viewer"],
  ] as const) {
    let user = (await listUsers(platform.db)).find(
      (user) => user.email === email,
    );
    if (!user)
      user = (
        await auth.api.signUpEmail({
          body: { email, name: `Browser ${role}`, password: fixture.password },
        })
      ).user;
    else await resetLocalPassword(platform.db, user.id, fixture.password);
    await setMembership(platform.db, fixture.organizationId, user.id, role);
  }
  await setWorkspaceAppEnabled(platform.db, fixture.organizationId, "support", true);
  try {
    await platform.runtime.execute(
      "support.ticket.create",
      {
        subject: "Example support question",
        description: "Confirm the next onboarding step.",
      },
      {
        organizationId: fixture.organizationId,
        actor: { kind: "service", id: "browser-fixture" },
        permissions: ["support:write"],
      },
      "browser-fixture:support-ticket",
    );
  } finally {
    await platform.db
      .delete(coreSchema.workspaceApps)
      .where(eq(coreSchema.workspaceApps.organizationId, fixture.organizationId));
  }
} finally {
  await platform.close();
}
