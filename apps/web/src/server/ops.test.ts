import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, like, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AlertPage,
  AlertRecord,
  AlertSource,
  AlertSourceCredential,
  IngestAlertResult,
  LinkedAlertTask,
  OpsResult,
  PLUGIN_API_VERSION,
  ProjectRecord,
  TaskRecord,
  TaskSearchResult,
  TicketRecord,
} from "@owneverything/contracts";
import {
  ActionError,
  actionReceipts,
  coreSchema,
  setWorkspaceAppEnabled,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import {
  serverPlugin as ops,
  storedSourceSecrets,
} from "@owneverything/mod-ops/server";
import {
  createOpsAlertHandler,
  OPS_ALERT_SERVICE_PERMISSIONS,
  signAlert,
} from "@owneverything/mod-ops/webhook";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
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
// Exactly the permissions the webhook adapter gives its service principal.
const ingestService = (organizationId: string) =>
  servicePrincipal(organizationId, OPS_ALERT_SERVICE_PERMISSIONS, "ops.alerts");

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
    AlertSourceCredential.parse(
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
        { alertId: null, applied: false, change: null, ticketId: null, taskId: null },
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
        { firing: 2, firingWithoutTicket: 1, firingUnlinked: 1 },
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

const today = () => new Date().toISOString().slice(0, 10);
const alertReference = (id: string | null) => ({ module: "ops", type: "alert", id });

/** Sends one signed delivery through the webhook adapter, as a monitoring tool would. */
function sender(
  handle: ReturnType<typeof createOpsAlertHandler>,
  secret: string,
  sourceKey = "production",
) {
  return (fields: object = {}) => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const payload = JSON.stringify(alert(fields));
    return handle(
      new Request(`https://example.test/api/ops/alerts/${sourceKey}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-owneverything-timestamp": timestamp,
          "x-owneverything-signature": signAlert(secret, timestamp, payload),
        },
        body: payload,
      }),
      sourceKey,
    );
  };
}

// ADR 0042 rule 8, restated by ADR 0079: a target app that is missing or
// disabled never costs the alert. Before ADR 0079 this delivery was rejected
// with 403 and nothing was recorded.
test(
  "ingest records the alert and skips the ticket or task while the target app is disabled",
  skipWithoutDatabase(),
  async () => {
    const t = await createTestPlatform({
      plugins: [ops, support, projects],
      enableApps: ["ops"],
    });
    try {
      const owner = await createMember(t.platform, t.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(t.platform, owner.principal);
      const source = AlertSourceCredential.parse(
        await asOwner("ops.source.create", {
          key: "production",
          name: "Production monitoring",
          autoTicket: true,
          ticketSeverity: "critical",
        }),
      );
      const secret = "disposable-alert-secret-for-disabled-support-test";
      const send = sender(
        createOpsAlertHandler(t.platform.runtime, {
          sources: [{ key: "production", organizationId: t.organizationId, secret }],
        }),
        secret,
      );
      const response = await send({ fingerprint: "disabled-support" });
      assert.equal(response.status, 200);
      const delivered = (await response.json()) as { applied: boolean; alertId: string };
      assert.equal(delivered.applied, true);

      const tickets = async () =>
        (
          (await t.platform.db.execute(
            sql`select count(*)::int as n from support_tickets where organization_id = ${t.organizationId}`,
          )) as Array<{ n: number }>
        )[0]?.n;
      assert.equal(await tickets(), 0);
      const read = async (id: string | null) =>
        AlertRecord.parse(await asOwner("ops.alert.get", { id }));
      let record = await read(delivered.alertId);
      assert.equal(record.status, "firing");
      assert.deepEqual(record.ticketIds, []);
      // The skip is stored on the alert for a person to see.
      assert.equal(record.ticketSkipped, "app_unavailable");
      assert.equal(record.taskSkipped, null);

      await enableApps(t.platform, t.organizationId, ["support"]);
      // Identical bytes are the same delivery, so a resend replays its recorded
      // outcome and opens nothing. A person creates the ticket from the alert,
      // or the alert's next new delivery does.
      const resent = await send({ fingerprint: "disabled-support" });
      assert.equal(resent.status, 200);
      assert.equal(await tickets(), 0);
      assert.equal((await read(delivered.alertId)).ticketSkipped, "app_unavailable");
      // The next new firing delivery opens the ticket and clears the note.
      const repeated = await send({
        fingerprint: "disabled-support",
        timestamp: "2026-10-31T08:05:00Z",
      });
      assert.equal(repeated.status, 200);
      assert.equal(await tickets(), 1);
      record = await read(delivered.alertId);
      assert.equal(record.ticketIds.length, 1);
      assert.equal(record.ticketSkipped, null);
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
      assert.equal(await tickets(), 2);

      // The same holds for Projects: disabled after the source was configured.
      const project = ProjectRecord.parse(
        await asOwner("projects.project.create", { name: "Platform incidents" }),
      );
      await asOwner("ops.source.update", {
        id: source.id,
        expectedVersion: source.version,
        autoTicket: false,
        autoTask: true,
        taskSeverity: "critical",
        taskProjectId: project.id,
      });
      await setWorkspaceAppEnabled(t.platform.db, t.organizationId, "projects", false);
      const skipped = await send({ fingerprint: "disabled-projects" });
      assert.equal(skipped.status, 200);
      const skippedId = ((await skipped.json()) as { alertId: string }).alertId;
      record = await read(skippedId);
      assert.deepEqual(record.taskIds, []);
      assert.equal(record.taskSkipped, "app_unavailable");
      await setWorkspaceAppEnabled(t.platform.db, t.organizationId, "projects", true);
      assert.equal(
        (
          await send({
            fingerprint: "disabled-projects",
            timestamp: "2026-10-31T08:05:00Z",
          })
        ).status,
        200,
      );
      record = await read(skippedId);
      assert.equal(record.taskIds.length, 1);
      assert.equal(record.taskSkipped, null);

      // A project that no longer exists is a refusal by Projects, not a lost alert.
      await t.platform.db.execute(
        sql`update ops_sources set task_project_id = ${randomUUID()} where organization_id = ${t.organizationId} and id = ${source.id}`,
      );
      const refused = await send({ fingerprint: "missing-project" });
      assert.equal(refused.status, 200);
      record = await read(((await refused.json()) as { alertId: string }).alertId);
      assert.deepEqual(record.taskIds, []);
      assert.equal(record.taskSkipped, "refused");
    } finally {
      await t.close();
    }
  },
);

test(
  "the task policy opens one Projects task titled with the alert title, as the intake service",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture([ops, support, projects]);
    try {
      const project = ProjectRecord.parse(
        await f.asOwner("projects.project.create", { name: "Platform incidents" }),
      );
      await expectActionError(
        f.source({ key: "no-project", autoTask: true }),
        "INVALID_INPUT",
        /Choose a project/,
      );
      await expectActionError(
        f.source({ key: "bad-project", autoTask: true, taskProjectId: randomUUID() }),
        "INVALID_INPUT",
        /Project is not available/,
      );
      await f.source({
        autoTask: true,
        taskSeverity: "error",
        taskProjectId: project.id,
      });
      const [listed] = z
        .array(AlertSource)
        .parse(await f.asOwner("ops.source.list", {}));
      assert.equal(listed?.autoTask, true);
      assert.equal(listed?.taskSeverity, "error");
      assert.equal(listed?.taskProjectId, project.id);
      assert.equal(listed?.lastDeliveryAt, null);

      const warning = await f.ingest({ fingerprint: "disk", severity: "warning" });
      assert.equal(warning.taskId, null);

      // Sender text is untrusted: control characters never reach the task title.
      const opened = await f.ingest({
        title: "Error rate\u0007 above\n‮threshold",
      });
      assert.ok(opened.taskId);
      assert.equal(opened.ticketId, null);
      const task = TaskRecord.parse(
        await f.asOwner("projects.task.get", { id: opened.taskId }),
      );
      assert.equal(task.title, "Error rate above threshold");
      assert.equal(task.projectId, project.id);
      assert.equal(task.priority, "urgent");
      assert.equal(task.triageState, "pending");
      assert.deepEqual(task.references, [alertReference(opened.alertId)]);
      // Only the title is copied: the sender's text, labels and URL stay in Ops.
      assert.ok(!JSON.stringify(task).includes("Private sender text"));
      assert.ok(!JSON.stringify(task).includes("monitoring.example.test"));
      // Projects records the service as the author of the task.
      const activity = z
        .array(z.object({ actor: z.object({ kind: z.string(), id: z.string() }) }))
        .parse(await f.asOwner("projects.task.activity", { taskId: task.id }));
      assert.deepEqual(activity.at(-1)?.actor, { kind: "service", id: "ops.alerts" });
      let record = AlertRecord.parse(
        await f.asOwner("ops.alert.get", { id: opened.alertId }),
      );
      assert.deepEqual(record.taskIds, [task.id]);
      assert.equal(record.taskSkipped, null);

      // Repeats, resolution and reopening find the linked task and never open a second.
      await f.ingest({ timestamp: "2026-10-31T08:01:00Z" });
      await f.ingest({ status: "resolved", timestamp: "2026-10-31T08:02:00Z" });
      const reopened = await f.ingest({ timestamp: "2026-10-31T08:03:00Z" });
      assert.equal(reopened.change, "reopened");
      assert.equal(reopened.taskId, null);
      const referencing = async (alertId: string | null) =>
        TaskSearchResult.parse(
          await f.asOwner("projects.task.search", {
            reference: alertReference(alertId),
            includeCompleted: true,
            today: today(),
          }),
        ).rows;
      assert.equal((await referencing(opened.alertId)).length, 1);
      assert.deepEqual(await f.asOwner("ops.alert.summary", {}), {
        firing: 2,
        firingWithoutTicket: 2,
        firingUnlinked: 1,
      });

      // A task that already references the alert is adopted instead of duplicated.
      const quiet = await f.ingest({ fingerprint: "queue", severity: "warning" });
      const byHand = TaskRecord.parse(
        await f.asOwner("projects.task.create", {
          projectId: project.id,
          title: "Investigate the queue",
          references: [alertReference(quiet.alertId)],
        }),
      );
      const escalated = await f.ingest({
        fingerprint: "queue",
        severity: "critical",
        timestamp: "2026-10-31T08:05:00Z",
      });
      assert.equal(escalated.taskId, byHand.id);
      assert.equal((await referencing(quiet.alertId)).length, 1);
      record = AlertRecord.parse(
        await f.asOwner("ops.alert.get", { id: quiet.alertId }),
      );
      assert.deepEqual(record.taskIds, [byHand.id]);

      // Events and receipts stay metadata only.
      const published = await f.platform.db
        .select()
        .from(coreSchema.outbox)
        .where(eq(coreSchema.outbox.organizationId, f.organizationId));
      const stored = JSON.stringify([
        published.filter((e) => /^(ops|projects)\./.test(e.type)),
        await f.platform.db
          .select()
          .from(actionReceipts)
          .where(
            and(
              eq(actionReceipts.organizationId, f.organizationId),
              eq(actionReceipts.action, "ops.alert.ingest"),
            ),
          ),
      ]);
      assert.ok(!stored.includes("Error rate"));
      assert.ok(!stored.includes("Private sender text"));
    } finally {
      await f.close();
    }
  },
);

test(
  "people create or link a Projects task from an alert through Projects' public actions",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture([ops, support, projects]);
    try {
      const project = ProjectRecord.parse(
        await f.asOwner("projects.project.create", { name: "Platform incidents" }),
      );
      const source = await f.source();
      const { alertId } = await f.ingest();
      const asEditor = call(f.platform, f.editor.principal);
      const read = async () =>
        AlertRecord.parse(await asEditor("ops.alert.get", { id: alertId }));
      const first = await read();
      await expectActionError(
        call(f.platform, f.viewer.principal)("ops.alert.linkTask", {
          id: alertId,
          expectedVersion: first.version,
          task: { kind: "new", projectId: project.id },
        }),
        "FORBIDDEN",
      );
      // Neither the request nor the source names a project.
      await expectActionError(
        asEditor("ops.alert.linkTask", {
          id: alertId,
          expectedVersion: first.version,
          task: { kind: "new" },
        }),
        "INVALID_INPUT",
        /Choose a project/,
      );
      await expectActionError(
        asEditor("ops.alert.linkTask", {
          id: alertId,
          expectedVersion: first.version,
          task: { kind: "existing", taskId: randomUUID() },
        }),
        "NOT_FOUND",
      );
      const created = LinkedAlertTask.parse(
        await asEditor("ops.alert.linkTask", {
          id: alertId,
          expectedVersion: first.version,
          task: { kind: "new", projectId: project.id },
        }),
      );
      const task = TaskRecord.parse(
        await asEditor("projects.task.get", { id: created.taskId }),
      );
      assert.equal(task.title, "Error rate above threshold");
      assert.equal(task.priority, "urgent");
      // A person decided to create it, so it does not wait in triage.
      assert.equal(task.triageState, null);
      assert.deepEqual(task.references, [alertReference(alertId)]);
      await expectActionError(
        asEditor("ops.alert.linkTask", {
          id: alertId,
          expectedVersion: first.version,
          task: { kind: "new", projectId: project.id },
        }),
        "CONFLICT",
      );

      // An existing task gains the alert among its linked records.
      const existing = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: project.id,
          title: "Follow up with the on-call engineer",
        }),
      );
      const linked = LinkedAlertTask.parse(
        await asEditor("ops.alert.linkTask", {
          id: alertId,
          expectedVersion: created.version,
          task: { kind: "existing", taskId: existing.id },
        }),
      );
      assert.equal(linked.taskId, existing.id);
      assert.deepEqual(
        TaskRecord.parse(await asEditor("projects.task.get", { id: existing.id }))
          .references,
        [alertReference(alertId)],
      );
      await expectActionError(
        asEditor("ops.alert.linkTask", {
          id: alertId,
          expectedVersion: linked.version,
          task: { kind: "existing", taskId: existing.id },
        }),
        "CONFLICT",
        /already linked/,
      );
      assert.deepEqual(
        [...(await read()).taskIds].sort(),
        [created.taskId, existing.id].sort(),
      );

      // With a project on the source, "new" needs no project of its own.
      await f.asOwner("ops.source.update", {
        id: source.id,
        expectedVersion: source.version,
        taskProjectId: project.id,
      });
      const next = await f.ingest({ fingerprint: "second" });
      const second = AlertRecord.parse(
        await asEditor("ops.alert.get", { id: next.alertId }),
      );
      const defaulted = LinkedAlertTask.parse(
        await asEditor("ops.alert.linkTask", {
          id: second.id,
          expectedVersion: second.version,
          task: { kind: "new" },
        }),
      );
      assert.equal(
        TaskRecord.parse(await asEditor("projects.task.get", { id: defaulted.taskId }))
          .projectId,
        project.id,
      );
    } finally {
      await f.close();
    }
    // Ops still composes without Projects, and says so.
    const bare = await fixture([ops]);
    try {
      await expectActionError(
        bare.source({ autoTask: true, taskProjectId: randomUUID() }),
        "INVALID_INPUT",
        /Projects is not installed/,
      );
      await bare.source();
      const { alertId } = await bare.ingest();
      await expectActionError(
        bare.asOwner("ops.alert.linkTask", {
          id: alertId,
          expectedVersion: 1,
          task: { kind: "new", projectId: randomUUID() },
        }),
        "INVALID_INPUT",
        /Projects is not installed/,
      );
    } finally {
      await bare.close();
    }
  },
);

const encryptionEnv = [
  "OWNEVERYTHING_OPS_ENCRYPTION_KEY",
  "OWNEVERYTHING_APP_ENCRYPTION_KEY",
  "OWNEVERYTHING_AUTH_SECRET",
] as const;
/** Runs with exactly this encryption environment, then restores the previous one. */
async function withEncryption(key: string | null, run: () => Promise<void>) {
  const before = encryptionEnv.map((name) => process.env[name]);
  for (const name of encryptionEnv) delete process.env[name];
  if (key) process.env["OWNEVERYTHING_OPS_ENCRYPTION_KEY"] = key;
  try {
    await run();
  } finally {
    encryptionEnv.forEach((name, index) => {
      if (before[index] === undefined) delete process.env[name];
      else process.env[name] = before[index];
    });
  }
}

test(
  "a source's signing secret is generated, sealed, shown once, verified and rotated",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      await withEncryption(randomBytes(32).toString("base64"), async () => {
        const createKey = randomUUID();
        const input = { key: "production", name: "Production monitoring" };
        const created = AlertSourceCredential.parse(
          await f.asOwner("ops.source.create", input, createKey),
        );
        const secret = created.secret!;
        assert.match(secret, /^oeops_[A-Za-z0-9_-]{43}$/);
        // A replay of the same request never returns the secret again.
        assert.deepEqual(
          await f.asOwner("ops.source.create", input, createKey),
          { id: created.id, version: created.version },
        );
        const sources = async () =>
          z.array(AlertSource).parse(await f.asOwner("ops.source.list", {}));
        let [listed] = await sources();
        assert.equal(listed?.hasSecret, true);
        assert.equal(listed?.lastDeliveryAt, null);

        const stored = storedSourceSecrets(f.platform.db, f.organizationId);
        const handle = createOpsAlertHandler(f.platform.runtime, { stored });
        assert.equal((await sender(handle, secret)()).status, 200);
        [listed] = await sources();
        assert.ok(listed?.lastDeliveryAt);
        assert.equal(
          (await sender(handle, "a-wrong-secret-that-is-long-enough-to-sign")()).status,
          401,
        );
        // An unregistered key is indistinguishable from a bad signature.
        assert.equal((await sender(handle, secret, "unknown")()).status, 401);

        // A key in both places verifies against the stored secret only.
        const hostSecret = "host-configured-secret-for-the-same-source-key";
        const both = createOpsAlertHandler(f.platform.runtime, {
          stored,
          sources: [
            { key: "production", organizationId: f.organizationId, secret: hostSecret },
            { key: "legacy", organizationId: f.organizationId, secret: hostSecret },
          ],
        });
        assert.equal((await sender(both, hostSecret)()).status, 401);
        assert.equal(
          (await sender(both, secret)({ fingerprint: "both" })).status,
          200,
        );

        // Another workspace's adapter cannot verify with this workspace's secret.
        const elsewhere = createOpsAlertHandler(f.platform.runtime, {
          stored: storedSourceSecrets(f.platform.db, randomUUID()),
        });
        assert.equal((await sender(elsewhere, secret)()).status, 401);

        await expectActionError(
          call(f.platform, {
            ...f.editor.principal,
            permissions: [...f.editor.principal.permissions, "ops:configure"],
          })("ops.source.rotateSecret", {
            id: created.id,
            expectedVersion: created.version,
          }),
          "FORBIDDEN",
          /owner/,
        );
        const rotated = AlertSourceCredential.parse(
          await f.asOwner("ops.source.rotateSecret", {
            id: created.id,
            expectedVersion: created.version,
          }),
        );
        assert.ok(rotated.secret && rotated.secret !== secret);
        assert.equal(rotated.version, created.version + 1);
        await expectActionError(
          f.asOwner("ops.source.rotateSecret", {
            id: created.id,
            expectedVersion: created.version,
          }),
          "CONFLICT",
        );
        // The replaced secret stops verifying at once.
        assert.equal(
          (await sender(handle, secret)({ fingerprint: "after-rotation" })).status,
          401,
        );
        assert.equal(
          (await sender(handle, rotated.secret)({ fingerprint: "after-rotation" }))
            .status,
          200,
        );

        // The sealed value is bound to its source: copied onto another row it does not open.
        const other = AlertSourceCredential.parse(
          await f.asOwner("ops.source.create", { key: "staging", name: "Staging" }),
        );
        await f.platform.db.execute(
          sql`update ops_sources set encrypted_secret = (select encrypted_secret from ops_sources where id = ${created.id}), secret_version = (select secret_version from ops_sources where id = ${created.id}) where id = ${other.id}`,
        );
        assert.deepEqual(await stored.secret("staging"), { status: "unreadable" });
        assert.equal(
          (await sender(handle, rotated.secret, "staging")()).status,
          401,
        );
        assert.equal((await sender(handle, other.secret!, "staging")()).status, 401);

        // Nor does it open in another workspace, on a source with the same key.
        const otherOrganization = randomUUID();
        await enableApps(f.platform, otherOrganization, ["ops"]);
        const otherOwner = await createMember(f.platform, otherOrganization, "owner", {
          rolePermissions,
        });
        const twin = AlertSourceCredential.parse(
          await call(f.platform, otherOwner.principal)("ops.source.create", {
            key: "production",
            name: "Same key, other workspace",
          }),
        );
        await f.platform.db.execute(
          sql`update ops_sources set encrypted_secret = (select encrypted_secret from ops_sources where id = ${created.id}), secret_version = (select secret_version from ops_sources where id = ${created.id}) where id = ${twin.id}`,
        );
        const otherStore = storedSourceSecrets(f.platform.db, otherOrganization);
        assert.deepEqual(await otherStore.secret("production"), {
          status: "unreadable",
        });
        assert.equal(
          (
            await sender(
              createOpsAlertHandler(f.platform.runtime, { stored: otherStore, log: () => {} }),
              rotated.secret,
            )()
          ).status,
          401,
        );

        // A sealed value kept from before a rotation does not open afterwards.
        const kept = AlertSourceCredential.parse(
          await f.asOwner("ops.source.create", { key: "kept", name: "Kept" }),
        );
        const sealedBefore = (
          (await f.platform.db.execute(
            sql`select encrypted_secret from ops_sources where id = ${kept.id}`,
          )) as Array<{ encrypted_secret: string }>
        )[0]!.encrypted_secret;
        const keptRotated = AlertSourceCredential.parse(
          await f.asOwner("ops.source.rotateSecret", {
            id: kept.id,
            expectedVersion: kept.version,
          }),
        );
        assert.deepEqual(await stored.secret("kept"), {
          status: "stored",
          secret: keptRotated.secret,
        });
        await f.platform.db.execute(
          sql`update ops_sources set encrypted_secret = ${sealedBefore} where id = ${kept.id}`,
        );
        assert.deepEqual(await stored.secret("kept"), { status: "unreadable" });
        assert.equal((await sender(handle, kept.secret!, "kept")()).status, 401);

        // When the encryption key changes, a stored secret stops opening. The
        // host binding for the same key must stay retired, not come back.
        const logged: string[] = [];
        const guarded = createOpsAlertHandler(f.platform.runtime, {
          stored,
          sources: [
            { key: "production", organizationId: f.organizationId, secret: hostSecret },
          ],
          log: (message) => logged.push(message),
        });
        await withEncryption(randomBytes(32).toString("base64"), async () => {
          assert.deepEqual(await stored.secret("production"), { status: "unreadable" });
          assert.equal(
            (await sender(guarded, hostSecret)({ fingerprint: "key-changed" })).status,
            401,
          );
          assert.equal(
            (await sender(guarded, rotated.secret!)({ fingerprint: "key-changed" }))
              .status,
            401,
          );
        });
        assert.equal(logged.length, 1);
        assert.ok(!logged[0]!.includes(hostSecret) && !logged[0]!.includes(rotated.secret!));
        assert.ok(
          !(await f.list()).rows.some((row) => row.fingerprint === "key-changed"),
        );
        // With the key restored the stored secret verifies again, and only it.
        assert.equal(
          (await sender(guarded, rotated.secret)({ fingerprint: "key-restored" }))
            .status,
          200,
        );
        assert.equal(
          (await sender(guarded, hostSecret)({ fingerprint: "key-restored-host" }))
            .status,
          401,
        );

        // No read, event, receipt or stored row carries a plaintext secret.
        const rows = await f.platform.db.execute(
          sql`select * from ops_sources where organization_id = ${f.organizationId}`,
        );
        const everything = JSON.stringify([
          await sources(),
          rows,
          await f.platform.db
            .select()
            .from(coreSchema.outbox)
            .where(eq(coreSchema.outbox.organizationId, f.organizationId)),
          await f.platform.db
            .select()
            .from(actionReceipts)
            .where(eq(actionReceipts.organizationId, f.organizationId)),
        ]);
        for (const value of [secret, rotated.secret, other.secret!])
          assert.ok(!everything.includes(value));
        assert.ok(!JSON.stringify(await sources()).includes("encrypted"));

        // A source with no stored secret keeps verifying against host configuration.
        await withEncryption(null, async () => {
          const legacy = AlertSourceCredential.parse(
            await f.asOwner("ops.source.create", { key: "legacy", name: "Legacy" }),
          );
          assert.equal(legacy.secret, undefined);
          assert.equal(
            (await sources()).find((s) => s.key === "legacy")?.hasSecret,
            false,
          );
          assert.equal((await sender(both, hostSecret, "legacy")()).status, 200);
          await expectActionError(
            f.asOwner("ops.source.rotateSecret", {
              id: legacy.id,
              expectedVersion: legacy.version,
            }),
            "INVALID_INPUT",
            /Secret storage is not configured/,
          );
        });
      });
    } finally {
      await f.close();
    }
  },
);

test(
  "a fault in the target app is not filed as a refusal: the delivery rolls back and is retried",
  skipWithoutDatabase(),
  async () => {
    let fault: "none" | "forbidden" | "shape" = "none";
    const faulty: ServerPlugin = {
      manifest: {
        name: "ops-test-faulty-projects",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["project:write"],
        actions: [],
        publishes: [],
        subscribes: [],
      },
      install({ actions }) {
        actions.override({
          plugin: "ops-test-faulty-projects",
          action: "projects.task.create",
          async handler(_, __, next) {
            if (fault === "forbidden")
              throw new ActionError("FORBIDDEN", "internal detail that must not leak");
            // A result Projects' own contract rejects, as after a schema drift.
            if (fault === "shape") return { unexpected: true };
            return next();
          },
        });
      },
    };
    const f = await fixture([ops, support, projects, faulty]);
    try {
      const project = ProjectRecord.parse(
        await f.asOwner("projects.project.create", { name: "Platform incidents" }),
      );
      await f.source({ autoTask: true, taskProjectId: project.id });
      const secret = "disposable-alert-secret-for-fault-tests-only";
      const send = sender(
        createOpsAlertHandler(f.platform.runtime, {
          sources: [{ key: "production", organizationId: f.organizationId, secret }],
        }),
        secret,
      );
      for (const kind of ["forbidden", "shape"] as const) {
        fault = kind;
        let caught: unknown;
        await assert.rejects(f.ingest({ fingerprint: kind }), (error) => {
          caught = error;
          return true;
        });
        // Not an ActionError: the adapter must answer with a retryable status.
        assert.ok(!(caught instanceof ActionError), kind);
        assert.match(String((caught as Error).message), /could not route alert/);
        assert.ok(!String((caught as Error).message).includes("internal detail"));
        const response = await send({ fingerprint: kind });
        assert.equal(response.status, 503, kind);
        assert.ok(!(await response.text()).includes("internal detail"));
        // Nothing was recorded, so nothing is marked as refused.
        assert.ok(!(await f.list()).rows.some((row) => row.fingerprint === kind));
      }
      // An intake principal that lacks a permission is a fault too, not a refusal.
      fault = "none";
      await assert.rejects(
        f.platform.runtime.execute(
          "ops.alert.ingest",
          { sourceKey: "production", alert: alert({ fingerprint: "no-permission" }) },
          servicePrincipal(f.organizationId, ["ops:ingest", "project:read"], "ops.alerts"),
          randomUUID(),
        ),
        /could not route alert .* FORBIDDEN/,
      );
      assert.ok(
        !(await f.list()).rows.some((row) => row.fingerprint === "no-permission"),
      );
      // The same delivery succeeds once the fault is gone.
      const retried = await send({ fingerprint: "forbidden" });
      assert.equal(retried.status, 200);
      const [recorded] = (await f.list()).rows.filter(
        (row) => row.fingerprint === "forbidden",
      );
      assert.equal(recorded?.taskIds.length, 1);
      assert.equal(recorded?.taskSkipped, null);
    } finally {
      await f.close();
    }
  },
);

test(
  "sender text with a NUL or an unpaired surrogate is recorded without them",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      await f.source();
      const nul = String.fromCharCode(0);
      const high = String.fromCharCode(0xd800);
      const low = String.fromCharCode(0xdc00);
      const replacement = String.fromCharCode(0xfffd);
      const odd = {
        name: `Rule${nul}`,
        title: `Disk${nul} full ${high}`,
        text: `a${nul}b${low}`,
        labels: { service: `api${nul}`, note: `x${high}` },
        url: "https://monitoring.example.test/alerts/2",
      };
      // Before this was handled, Postgres refused the row and every retry failed.
      const direct = await f.ingest({ ...odd, fingerprint: "odd-direct" });
      assert.equal(direct.applied, true);
      const record = AlertRecord.parse(
        await f.asOwner("ops.alert.get", { id: direct.alertId }),
      );
      assert.equal(record.name, "Rule");
      assert.equal(record.title, `Disk full ${replacement}`);
      assert.equal(record.summary, `ab${replacement}`);
      assert.equal(record.service, "api");
      assert.deepEqual(record.labels, { service: "api", note: `x${replacement}` });
      // The same through the adapter, where JSON carries them as escapes.
      const secret = "disposable-alert-secret-for-odd-text-tests";
      const response = await sender(
        createOpsAlertHandler(f.platform.runtime, {
          sources: [{ key: "production", organizationId: f.organizationId, secret }],
        }),
        secret,
      )({ ...odd, fingerprint: "odd-webhook" });
      assert.equal(response.status, 200);
      // A title that is nothing but a NUL falls back to the rule name.
      const blank = await f.ingest({ fingerprint: "blank-title", title: nul });
      assert.equal(
        AlertRecord.parse(await f.asOwner("ops.alert.get", { id: blank.alertId }))
          .title,
        "HighErrorRate",
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "alert summary counts a workspace's own links, even when two workspaces share an alert ID",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      await f.source();
      const { alertId } = await f.ingest();
      const first = AlertRecord.parse(await f.asOwner("ops.alert.get", { id: alertId }));
      await f.asOwner("ops.alert.linkTicket", {
        id: alertId,
        expectedVersion: first.version,
        ticket: { kind: "new" },
      });
      assert.deepEqual(await f.asOwner("ops.alert.summary", {}), {
        firing: 1,
        firingWithoutTicket: 0,
        firingUnlinked: 0,
      });

      // Alert IDs are unique per workspace, not globally: the key is (workspace, id).
      const otherOrganization = randomUUID();
      await enableApps(f.platform, otherOrganization, ["ops", "support"]);
      const otherOwner = await createMember(f.platform, otherOrganization, "owner", {
        rolePermissions,
      });
      const asOther = call(f.platform, otherOwner.principal);
      const otherSource = AlertSourceCredential.parse(
        await asOther("ops.source.create", { key: "production", name: "Other" }),
      );
      await f.platform.db.execute(
        sql`insert into ops_alerts (organization_id, id, source_id, fingerprint, name, severity, status, title, summary, labels, first_seen_at, last_seen_at, observed_at)
            select ${otherOrganization}, id, ${otherSource.id}::uuid, fingerprint, name, severity, status, title, summary, labels, first_seen_at, last_seen_at, observed_at
            from ops_alerts where organization_id = ${f.organizationId} and id = ${alertId}`,
      );
      // The other workspace's alert has no ticket; the first workspace's link is not its own.
      assert.deepEqual(await asOther("ops.alert.summary", {}), {
        firing: 1,
        firingWithoutTicket: 1,
        firingUnlinked: 1,
      });
      assert.deepEqual(
        AlertRecord.parse(await asOther("ops.alert.get", { id: alertId })).ticketIds,
        [],
      );
    } finally {
      await f.close();
    }
  },
);
