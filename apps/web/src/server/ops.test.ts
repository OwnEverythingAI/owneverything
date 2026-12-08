import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, like, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AlertPage,
  AlertRecord,
  AlertSource,
  IngestAlertResult,
  OpsResult,
  PLUGIN_API_VERSION,
  TicketRecord,
} from "@owneverything/contracts";
import {
  actionReceipts,
  coreSchema,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { serverPlugin as ops } from "@owneverything/mod-ops/server";
import { createOpsAlertHandler, signAlert } from "@owneverything/mod-ops/webhook";
import { serverPlugin as support } from "@owneverything/mod-support/server";
import {
  call,
  createMember,
  createTestPlatform,
  enableApps,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { rolePermissions } from "./role-permissions.ts";

const alert = (fields: object = {}) => ({
  version: 1,
  name: "HighErrorRate",
  fingerprint: "api:error-rate",
  severity: "critical",
  status: "firing",
  title: "Error rate above threshold",
  text: "Private sender text that must stay in Ops",
  labels: { service: "api", release: "2026.10.31", environment: "production" },
  url: "https://monitoring.example.test/alerts/1",
  timestamp: "2026-10-31T08:00:00Z",
  ...fields,
});
const ingestService = (organizationId: string) =>
  servicePrincipal(organizationId, ["ops:ingest", "support:write"], "ops.alerts");

async function fixture(plugins: ServerPlugin[] = [ops, support]) {
  const t = await createTestPlatform({
    plugins,
    enableApps: ["ops", "support"],
  });
  const owner = await createMember(t.platform, t.organizationId, "owner", {
    rolePermissions,
  });
  const editor = await createMember(t.platform, t.organizationId, "editor", {
    rolePermissions,
  });
  const viewer = await createMember(t.platform, t.organizationId, "viewer", {
    rolePermissions,
  });
  const asOwner = call(t.platform, owner.principal);
  const service = ingestService(t.organizationId);
  const ingest = (fields: object = {}, key = randomUUID(), sourceKey = "production") =>
    t.platform.runtime
      .execute("ops.alert.ingest", { sourceKey, alert: alert(fields) }, service, key)
      .then((value) => IngestAlertResult.parse(value));
  const source = async (fields: object = {}) =>
    OpsResult.parse(
      await asOwner("ops.source.create", {
        key: "production",
        name: "Production monitoring",
        ...fields,
      }),
    );
  const list = async (input: object = {}, principal: Principal = owner.principal) =>
    AlertPage.parse(await call(t.platform, principal)("ops.alert.list", input));
  return { ...t, owner, editor, viewer, asOwner, service, ingest, source, list };
}

test(
  "ingest records, deduplicates, resolves and reopens alerts with metadata-only events",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      await f.source();
      const opened = await f.ingest();
      assert.equal(opened.change, "opened");
      assert.equal(opened.ticketId, null);
      let [row] = (await f.list()).rows;
      assert.equal(row?.deliveryCount, 1);
      assert.equal(row?.service, "api");
      assert.equal(row?.release, "2026.10.31");
      assert.equal(row?.environment, "production");
      assert.equal(row?.status, "firing");

      const repeat = await f.ingest({ timestamp: "2026-10-31T08:05:00Z" });
      assert.equal(repeat.change, "repeated");
      assert.equal(repeat.alertId, opened.alertId);
      [row] = (await f.list()).rows;
      assert.equal(row?.deliveryCount, 2);
      assert.ok(row!.lastSeenAt >= row!.firstSeenAt);

      // An older delivery is acknowledged but never overwrites newer state.
      const stale = await f.ingest({
        timestamp: "2026-10-31T07:00:00Z",
        title: "Stale title",
      });
      assert.equal(stale.applied, false);
      const resolved = await f.ingest({
        status: "resolved",
        timestamp: "2026-10-31T09:00:00Z",
      });
      assert.equal(resolved.change, "resolved");
      const current = AlertRecord.parse(
        await f.asOwner("ops.alert.get", { id: opened.alertId }),
      );
      assert.equal(current.status, "resolved");
      assert.ok(current.resolvedAt);
      assert.equal(current.title, "Error rate above threshold");
      assert.equal((await f.list({ status: "firing" })).rows.length, 0);
      const reopened = await f.ingest({ timestamp: "2026-10-31T10:00:00Z" });
      assert.equal(reopened.change, "reopened");
      assert.equal(
        AlertRecord.parse(await f.asOwner("ops.alert.get", { id: opened.alertId }))
          .resolvedAt,
        null,
      );
      // A resolution for a fingerprint never seen is acknowledged without a record.
      assert.deepEqual(
        await f.ingest({ fingerprint: "never-seen", status: "resolved" }),
        { alertId: null, applied: false, change: null, ticketId: null },
      );
      const events = await f.platform.db
        .select()
        .from(coreSchema.outbox)
        .where(
          and(
            eq(coreSchema.outbox.organizationId, f.organizationId),
            like(coreSchema.outbox.type, "ops.alert.%"),
          ),
        );
      assert.deepEqual(
        events.map((e) => (e.payload as { change: string }).change).sort(),
        ["opened", "reopened", "repeated", "resolved"],
      );
      const stored = JSON.stringify([
        events,
        await f.platform.db
          .select()
          .from(actionReceipts)
          .where(eq(actionReceipts.organizationId, f.organizationId)),
      ]);
      assert.ok(!stored.includes("Private sender text"));
      assert.ok(!stored.includes("Error rate above threshold"));
    } finally {
      await f.close();
    }
  },
);

test(
  "only the trusted intake service can ingest; disabled sources reject; retry keys and tenants isolate",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const source = await f.source();
      const input = { sourceKey: "production", alert: alert() };
      for (const member of [f.owner, f.editor, f.viewer]) {
        assert.ok(!member.principal.permissions.includes("ops:ingest"));
        await expectActionError(
          call(f.platform, member.principal)("ops.alert.ingest", input),
          "FORBIDDEN",
          /ops:ingest/,
        );
      }
      // Holding the permission is not enough without the named service identity.
      await expectActionError(
        call(f.platform, {
          ...f.owner.principal,
          permissions: [...f.owner.principal.permissions, "ops:ingest"],
        })("ops.alert.ingest", input),
        "FORBIDDEN",
        /intake service/,
      );
      await expectActionError(
        call(
          f.platform,
          servicePrincipal(f.organizationId, ["ops:ingest"], "other.service"),
        )("ops.alert.ingest", input),
        "FORBIDDEN",
        /intake service/,
      );
      await expectActionError(
        call(f.platform, {
          ...f.editor.principal,
          permissions: [...f.editor.principal.permissions, "ops:configure"],
        })("ops.source.create", {
          key: "staging",
          name: "Staging",
        }),
        "FORBIDDEN",
        /owner/,
      );

      const key = randomUUID();
      const [a, b] = await Promise.all([f.ingest({}, key), f.ingest({}, key)]);
      assert.deepEqual(a, b);
      assert.equal((await f.list()).rows[0]?.deliveryCount, 1);
      await f.ingest({}, key);
      assert.equal((await f.list()).rows[0]?.deliveryCount, 1);

      // A second workspace with the same source key is invisible to the first binding.
      const otherOrganization = randomUUID();
      await enableApps(f.platform, otherOrganization, ["ops", "support"]);
      const otherOwner = await createMember(
        f.platform,
        otherOrganization,
        "owner",
        { rolePermissions },
      );
      await call(f.platform, otherOwner.principal)("ops.source.create", {
        key: "production",
        name: "Other workspace",
      });
      const secret = "disposable-alert-secret-for-integration-tests";
      const handle = createOpsAlertHandler(f.platform.runtime, {
        sources: [{ key: "production", organizationId: f.organizationId, secret }],
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const send = (payload: string) =>
        handle(
          new Request("https://example.test/api/ops/alerts/production", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-owneverything-timestamp": timestamp,
              "x-owneverything-signature": signAlert(secret, timestamp, payload),
            },
            body: payload,
          }),
          "production",
        );
      // The body cannot select a workspace: unknown fields are rejected outright.
      assert.equal(
        (
          await send(
            JSON.stringify(
              alert({ fingerprint: "tenant-check", organizationId: otherOrganization }),
            ),
          )
        ).status,
        400,
      );
      const clean = JSON.stringify(alert({ fingerprint: "tenant-check" }));
      assert.equal((await send(clean)).status, 200);
      assert.equal((await send(clean)).status, 200);
      assert.equal(
        (await f.list()).rows.find((r) => r.fingerprint === "tenant-check")
          ?.deliveryCount,
        1,
      );
      assert.equal((await f.list({}, otherOwner.principal)).rows.length, 0);
      await expectActionError(
        f.list({}, { ...otherOwner.principal, organizationId: f.organizationId }),
        "FORBIDDEN",
      );
      // A service bound to the other workspace cannot reach this workspace's alerts.
      const crossed = IngestAlertResult.parse(
        await f.platform.runtime.execute(
          "ops.alert.ingest",
          { sourceKey: "production", alert: alert({ fingerprint: "cross" }) },
          ingestService(otherOrganization),
          randomUUID(),
        ),
      );
      assert.ok(!(await f.list()).rows.some((r) => r.id === crossed.alertId));
      assert.equal((await f.list({}, otherOwner.principal)).rows.length, 1);
      await expectActionError(
        f.platform.runtime.execute(
          "ops.alert.ingest",
          { sourceKey: "staging", alert: alert() },
          f.service,
          randomUUID(),
        ),
        "NOT_FOUND",
      );

      const [current] = z
        .array(AlertSource)
        .parse(await f.asOwner("ops.source.list", {}));
      await f.asOwner("ops.source.update", {
        id: source.id,
        expectedVersion: current!.version,
        name: current!.name,
        enabled: false,
        autoTicket: false,
        ticketSeverity: "critical",
      });
      await expectActionError(f.ingest(), "FORBIDDEN", /disabled/);
      await expectActionError(
        f.asOwner("ops.source.update", {
          id: source.id,
          expectedVersion: current!.version,
          name: current!.name,
          enabled: true,
          autoTicket: false,
          ticketSeverity: "critical",
        }),
        "CONFLICT",
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "the automatic ticket policy creates one generic linked ticket atomically",
  skipWithoutDatabase(),
  async () => {
    let fail = false;
    const policy: ServerPlugin = {
      manifest: {
        name: "ops-test-policy",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["support:write"],
        actions: [],
        publishes: [],
        subscribes: [],
      },
      install({ actions }) {
        actions.override({
          plugin: "ops-test-policy",
          action: "support.ticket.create",
          async handler(_, __, next) {
            const result = await next();
            if (fail) throw new Error("Deliberate rollback");
            return result;
          },
        });
      },
    };
    const f = await fixture([ops, support, policy]);
    try {
      await f.source({ autoTicket: true, ticketSeverity: "error" });
      const warning = await f.ingest({ fingerprint: "disk", severity: "warning" });
      assert.equal(warning.ticketId, null);

      fail = true;
      await assert.rejects(f.ingest(), /rollback/);
      assert.equal(
        (await f.list()).rows.filter((r) => r.fingerprint === "api:error-rate").length,
        0,
      );
      assert.deepEqual(await f.asOwner("support.ticket.list", {}), []);

      fail = false;
      const opened = await f.ingest();
      assert.ok(opened.ticketId);
      const ticket = TicketRecord.parse(
        await f.asOwner("support.ticket.get", { id: opened.ticketId }),
      );
      assert.match(ticket.subject, /^Alert follow-up [0-9a-f]{8} \(critical\)$/);
      assert.match(ticket.description, new RegExp(opened.alertId!));
      assert.ok(!JSON.stringify(ticket).includes("Private sender text"));
      assert.ok(!JSON.stringify(ticket).includes("Error rate above threshold"));
      assert.deepEqual(ticket.createdBy, { kind: "service", id: "ops.alerts" });
      const record = AlertRecord.parse(
        await f.asOwner("ops.alert.get", { id: opened.alertId }),
      );
      assert.deepEqual(record.ticketIds, [opened.ticketId]);

      // Repeats, resolution and reopening never open a second ticket or close the first.
      await f.ingest({ timestamp: "2026-10-31T08:01:00Z" });
      await f.ingest({ status: "resolved", timestamp: "2026-10-31T08:02:00Z" });
      await f.ingest({ timestamp: "2026-10-31T08:03:00Z" });
      const tickets = z
        .array(TicketRecord)
        .parse(await f.asOwner("support.ticket.list", {}));
      assert.equal(tickets.length, 1);
      assert.equal(tickets[0]?.status, "open");
      assert.deepEqual(
        await f.asOwner("ops.alert.summary", {}),
        { firing: 2, firingWithoutTicket: 1 },
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "people link alerts to tickets through Support's public actions and validation",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      await f.source();
      const { alertId } = await f.ingest();
      const asEditor = call(f.platform, f.editor.principal);
      const first = AlertRecord.parse(await asEditor("ops.alert.get", { id: alertId }));
      const existing = TicketRecord.parse(
        await asEditor("support.ticket.create", { subject: "Customer reports errors" }),
      );
      await expectActionError(
        call(f.platform, f.viewer.principal)("ops.alert.linkTicket", {
          id: alertId,
          expectedVersion: first.version,
          ticket: { kind: "new" },
        }),
        "FORBIDDEN",
      );
      await expectActionError(
        asEditor("ops.alert.linkTicket", {
          id: alertId,
          expectedVersion: first.version,
          ticket: { kind: "existing", ticketId: randomUUID() },
        }),
        "NOT_FOUND",
      );
      const linked = OpsResult.parse(
        await asEditor("ops.alert.linkTicket", {
          id: alertId,
          expectedVersion: first.version,
          ticket: { kind: "existing", ticketId: existing.id },
        }),
      );
      await expectActionError(
        asEditor("ops.alert.linkTicket", {
          id: alertId,
          expectedVersion: first.version,
          ticket: { kind: "new" },
        }),
        "CONFLICT",
      );
      await expectActionError(
        asEditor("ops.alert.linkTicket", {
          id: alertId,
          expectedVersion: linked.version,
          ticket: { kind: "existing", ticketId: existing.id },
        }),
        "CONFLICT",
        /already linked/,
      );
      // Support validates the optional company link.
      await expectActionError(
        asEditor("ops.alert.linkTicket", {
          id: alertId,
          expectedVersion: linked.version,
          ticket: { kind: "new", companyId: randomUUID() },
        }),
        "INVALID_INPUT",
        /Company/,
      );
      await asEditor("ops.alert.linkTicket", {
        id: alertId,
        expectedVersion: linked.version,
        ticket: { kind: "new" },
      });
      const record = AlertRecord.parse(await asEditor("ops.alert.get", { id: alertId }));
      assert.equal(record.ticketIds.length, 2);
      assert.ok(record.ticketIds.includes(existing.id));

      // Stored-data filters and keyset pagination.
      for (const [index, severity] of ["info", "warning", "error"].entries())
        await f.ingest({ fingerprint: `check-${index}`, severity });
      assert.equal((await f.list({ severity: "warning" })).rows.length, 1);
      const page = await f.list({ limit: 2 });
      assert.equal(page.rows.length, 2);
      assert.ok(page.nextCursor);
      const next = await f.list({ limit: 2, cursor: page.nextCursor });
      assert.equal(next.rows.length, 2);
      assert.equal(next.nextCursor, null);
      assert.equal(
        new Set([...page.rows, ...next.rows].map((r) => r.id)).size,
        4,
      );
      await expectActionError(f.list({ cursor: "bogus" }), "INVALID_INPUT");
      assert.equal((await f.list({}, f.viewer.principal)).rows.length, 4);
    } finally {
      await f.close();
    }
  },
);

test(
  "Ops composes without Support and ticket creation fails clearly",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture([ops]);
    try {
      await expectActionError(
        f.source({ autoTicket: true }),
        "INVALID_INPUT",
        /Support is not installed/,
      );
      await f.source();
      const result = await f.ingest();
      assert.equal(result.applied, true);
      assert.equal(result.ticketId, null);
      const record = AlertRecord.parse(
        await f.asOwner("ops.alert.get", { id: result.alertId }),
      );
      await expectActionError(
        f.asOwner("ops.alert.linkTicket", {
          id: record.id,
          expectedVersion: record.version,
          ticket: { kind: "new" },
        }),
        "INVALID_INPUT",
        /Support is not installed/,
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "ops.source.update preserves omitted fields and checks support policy only when autoTicket is enabled",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const src = await f.source({
        name: "Production Alerts",
        autoTicket: true,
        ticketSeverity: "error",
      });
      const v2 = OpsResult.parse(
        await f.asOwner("ops.source.update", {
          id: src.id,
          expectedVersion: src.version,
          enabled: false,
        }),
      );
      let [listed] = z.array(AlertSource).parse(await f.asOwner("ops.source.list", {}));
      assert.equal(listed?.enabled, false);
      assert.equal(listed?.name, "Production Alerts");
      assert.equal(listed?.autoTicket, true);
      assert.equal(listed?.ticketSeverity, "error");

      await f.asOwner("ops.source.update", {
        id: src.id,
        expectedVersion: v2.version,
        ticketSeverity: "warning",
      });
      [listed] = z.array(AlertSource).parse(await f.asOwner("ops.source.list", {}));
      assert.equal(listed?.enabled, false);
      assert.equal(listed?.name, "Production Alerts");
      assert.equal(listed?.autoTicket, true);
      assert.equal(listed?.ticketSeverity, "warning");
    } finally {
      await f.close();
    }
    // Without Support installed, omitting autoTicket works while enabling autoTicket rejects
    const bare = await fixture([ops]);
    try {
      const src = await bare.source({ name: "Bare Alerts", autoTicket: false });
      const v2 = OpsResult.parse(
        await bare.asOwner("ops.source.update", {
          id: src.id,
          expectedVersion: src.version,
          enabled: false,
        }),
      );
      await expectActionError(
        bare.asOwner("ops.source.update", {
          id: src.id,
          expectedVersion: v2.version,
          autoTicket: true,
        }),
        "INVALID_INPUT",
        /Support is not installed/,
      );
    } finally {
      await bare.close();
    }
  },
);

test(
  "ops.alert.ingest and createOpsAlertHandler reject auto-ticket when support is disabled without writing tickets",
  skipWithoutDatabase(),
  async () => {
    const t = await createTestPlatform({
      plugins: [ops, support],
      enableApps: ["ops"],
    });
    try {
      const owner = await createMember(t.platform, t.organizationId, "owner", {
        rolePermissions,
      });
      await call(t.platform, owner.principal)("ops.source.create", {
        key: "production",
        name: "Production monitoring",
        autoTicket: true,
        ticketSeverity: "critical",
      });
      const secret = "disposable-alert-secret-for-disabled-support-test";
      const handle = createOpsAlertHandler(t.platform.runtime, {
        sources: [{ key: "production", organizationId: t.organizationId, secret }],
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const payload = JSON.stringify(alert({ fingerprint: "disabled-support" }));
      const response = await handle(
        new Request("https://example.test/api/ops/alerts/production", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-owneverything-timestamp": timestamp,
            "x-owneverything-signature": signAlert(secret, timestamp, payload),
          },
          body: payload,
        }),
        "production",
      );
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), {
        error: "Alert source is not accepting deliveries",
      });

      const [ticketRow] = (await t.platform.db.execute(
        sql`select count(*)::int as n from support_tickets where organization_id = ${t.organizationId}`,
      )) as Array<{ n: number }>;
      assert.equal(ticketRow?.n, 0);
      assert.equal(
        AlertPage.parse(
          await call(t.platform, owner.principal)("ops.alert.list", {}),
        ).rows.length,
        0,
      );

      await enableApps(t.platform, t.organizationId, ["support"]);
      const ingested = IngestAlertResult.parse(
        await t.platform.runtime.execute(
          "ops.alert.ingest",
          {
            sourceKey: "production",
            alert: alert({ fingerprint: "enabled-support" }),
          },
          ingestService(t.organizationId),
          randomUUID(),
        ),
      );
      assert.equal(ingested.applied, true);
      assert.ok(ingested.ticketId);
      const [afterEnableRow] = (await t.platform.db.execute(
        sql`select count(*)::int as n from support_tickets where organization_id = ${t.organizationId}`,
      )) as Array<{ n: number }>;
      assert.equal(afterEnableRow?.n, 1);
    } finally {
      await t.close();
    }
  },
);
