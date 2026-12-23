import { test } from "node:test";
import assert from "node:assert/strict";
import { captureInstallation, checkUpgrade } from "@owneverything/host/cli";
import {
  createTestPlatform,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { buildReferenceSurface } from "../api-surface/reference.ts";
import { installationOptions } from "./installation.ts";
import { serverHost } from "./workspace.ts";

test(
  "reference installation capture includes every enabled page and the complete published event contracts",
  skipWithoutDatabase(),
  async () => {
    const fixture = await createTestPlatform({ plugins: serverHost.plugins });
    try {
      const manifest = await captureInstallation(
        serverHost,
        installationOptions,
        process.env["DATABASE_URL"]!,
      );
      assert.deepEqual(manifest.enabledModules, [
        "crm",
        "projects",
        "support",
        "documents",
        "messaging",
        "agents",
        "memory",
        "inbox",
        "ops",
        "github",
        "calendar",
        "reports",
        "automations",
        "capture",
        "outbound",
        "remote-plugins",
        "billing",
        "broadcasts",
        "studio",
        "team",
      ]);
      assert.deepEqual(
        manifest.api.events,
        (await buildReferenceSurface()).events,
      );
      assert.deepEqual(Object.keys(manifest.api.events), [
        "agents.agent.paused",
        "agents.agent.resumed",
        "agents.management.changed",
        "agents.run.changed",
        "automations.configuration.published",
        "billing.invoice.created",
        "billing.invoice.paid",
        "billing.invoice.sent",
        "billing.invoice.updated",
        "billing.invoice.voided",
        "billing.payment.recorded",
        "billing.payment.unapplied",
        "billing.payment.unappliedResolved",
        "billing.paymentLink.ready",
        "broadcasts.audience.changed",
        "broadcasts.campaign.cancelled",
        "broadcasts.campaign.created",
        "broadcasts.campaign.paused",
        "broadcasts.campaign.scheduled",
        "broadcasts.campaign.sending",
        "broadcasts.campaign.sent",
        "broadcasts.campaign.updated",
        "broadcasts.circuit_breaker.tripped",
        "broadcasts.consent.recorded",
        "broadcasts.consent.revoked",
        "broadcasts.sender.changed",
        "broadcasts.sender.dns_verified",
        "broadcasts.suppression.added",
        "broadcasts.suppression.removed",
        "broadcasts.webhook.processed",
        "calendar.attendance.changed",
        "calendar.calendar.changed",
        "calendar.event.changed",
        "calendar.feed.changed",
        "capture.form.changed",
        "capture.submission.confirmed",
        "capture.submission.crm_synced",
        "capture.submission.pending_confirmation",
        "capture.submission.received",
        "crm.deal.won",
        "crm.listEntry.changed",
        "documents.comment.changed",
        "github.installation.changed",
        "github.item.changed",
        "github.pull_request.merged",
        "github.repository.changed",
        "inbox.alias.routed",
        "inbox.changed",
        "inbox.message.received",
        "memory.changed",
        "memory.entry.archived",
        "memory.entry.created",
        "memory.entry.updated",
        "memory.reply.changed",
        "ops.alert.changed",
        "ops.source.changed",
        "outbound.batch.prepared",
        "outbound.circuit_breaker.tripped",
        "outbound.delivery.changed",
        "outbound.enrollment.changed",
        "outbound.enrollment.halted",
        "outbound.sequence.changed",
        "projects.comment.changed",
        "projects.cycle.changed",
        "projects.milestone.changed",
        "projects.project.created",
        "remote-plugins.app.changed",
        "remote-plugins.plugin.changed",
        "remote-plugins.run.changed",
        "studio.asset.changed",
        "studio.campaign.changed",
        "studio.connection.changed",
        "studio.destination.changed",
        "studio.draft.changed",
        "studio.draft.exported",
        "studio.learning.promoted",
        "studio.learning.proposed",
        "studio.learning.rejected",
        "studio.publication.changed",
        "studio.publication.failed",
        "studio.publication.published",
        "studio.publication.uncertain",
        "studio.utm_link.changed",
        "support.cannedReply.changed",
        "support.message.changed",
        "support.message.received",
        "support.relation.changed",
        "support.sla.breached",
        "support.ticket.merged",
        "support.ticket.unmerged",
      ]);
      // The prior reference CLI installed Agents but omitted its enabled page
      // and event schemas. Correcting that metadata must not require a data
      // migration or reject an otherwise matching saved installation.
      const legacy = await captureInstallation(
        serverHost,
        {
          ...installationOptions,
          enabledModules: installationOptions.enabledModules.filter(
            (name) => name !== "agents",
          ),
          events: installationOptions.events!.filter(
            (event) => !event.type.startsWith("agents."),
          ),
        },
        process.env["DATABASE_URL"]!,
      );
      const upgrade = await checkUpgrade(
        legacy,
        serverHost,
        installationOptions,
        process.env["DATABASE_URL"]!,
      );
      assert.equal(upgrade.compatible, true, upgrade.errors.join("\n"));
      assert(
        Object.values(upgrade.pendingMigrations).every(
          (entries) => entries.length === 0,
        ),
      );
    } finally {
      await fixture.close();
    }
  },
);
