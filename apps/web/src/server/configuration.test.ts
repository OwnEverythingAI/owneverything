import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { sql } from "drizzle-orm";
import {
  ConfigurationRevision,
  CompanyRecord,
  ProjectRecord,
  OnboardingTemplate,
} from "@owneverything/contracts";
import { type ServerPlugin, ConfigurationRegistry } from "@owneverything/core";
import {
  createTestPlatform,
  createMember,
  call,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { defaultPlugins, createPlatform } from "./platform.ts";
import { rolePermissions } from "./workspace.ts";
import { captureInstallation, checkUpgrade } from "@owneverything/host/cli";

const content = {
  key: "projects.custom",
  version: "1",
  name: "Configured onboarding",
  description: "Customer instructions",
  tasks: [
    {
      key: "welcome",
      title: "Welcome call",
      description: "Meet the team",
      dueAfterDays: 4,
    },
  ],
};
const permissions = ["project:read", "project:write", "onboarding:run"];
test(
  "onboarding revisions enforce publication authority, retries, concurrency, scope, snapshots and revert",
  skipWithoutDatabase(),
  async () => {
    const fixture = await createTestPlatform({
      plugins: defaultPlugins,
      enableApps: ["crm"],
    });
    const { platform, organizationId } = fixture;
    try {
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      const editor = await createMember(platform, organizationId, "editor", {
        rolePermissions,
      });
      const execute = call(platform, owner.principal);
      const publish = (
        data: unknown,
        expectedRevision: number | null,
        key: string = randomUUID(),
      ) =>
        execute(
          "projects.configuration.publish",
          { content: data, expectedRevision },
          key,
        ).then(ConfigurationRevision.parse);
      await expectActionError(
        call(platform, editor.principal)("projects.configuration.publish", {
          content,
          expectedRevision: null,
        }),
        "FORBIDDEN",
      );
      await assert.rejects(
        publish(
          { ...content, tasks: [content.tasks[0], content.tasks[0]] },
          null,
        ),
      );
      const first = await publish(content, null, "first-publication");
      assert.equal(first.receiptKey, "first-publication");
      assert.deepEqual(
        await publish(content, null, "first-publication"),
        first,
      );
      const receipts = await platform.db.execute(
        sql`select * from action_receipts where organization_id = ${organizationId} and key = 'first-publication'`,
      );
      assert.equal(receipts.length, 1);
      const company = CompanyRecord.parse(
        await execute("crm.company.create", { name: "Config example" }),
      );
      const asService = call(
        platform,
        servicePrincipal(organizationId, permissions),
      );
      const input = {
        eventId: randomUUID(),
        occurredAt: "2026-10-27T12:00:00Z",
        triggeredBy: owner.principal.actor,
        deal: {
          dealId: randomUUID(),
          customerId: company.id,
          valueMinor: 1,
          currency: "USD",
        },
      };
      const project = ProjectRecord.parse(
        await asService("projects.onboarding.create", input),
      );
      assert.equal(project.name, content.name);
      assert.deepEqual(project.onboarding?.template.configuration, {
        revisionId: first.id,
        schemaVersion: 1,
      });
      const contenders = await Promise.allSettled([
        publish({ ...content, name: "Second" }, 1),
        publish({ ...content, name: "Third" }, 1),
      ]);
      assert.equal(
        contenders.filter((r) => r.status === "fulfilled").length,
        1,
      );
      assert.equal(contenders.filter((r) => r.status === "rejected").length, 1);
      assert.deepEqual(
        await asService("projects.onboarding.create", {
          ...input,
          eventId: randomUUID(),
        }),
        project,
      );
      const reverted = ConfigurationRevision.parse(
        await execute("projects.configuration.revert", {
          revisionId: first.id,
          expectedRevision: 2,
        }),
      );
      assert.equal(reverted.revision, 3);
      assert.deepEqual(reverted.content, first.content);
      const other = await createMember(platform, randomUUID(), "owner", {
        rolePermissions,
      });
      await expectActionError(
        call(platform, other.principal)("projects.configuration.revert", {
          revisionId: first.id,
          expectedRevision: 1,
        }),
        "NOT_FOUND",
      );
      const history = (await execute("projects.configuration.get", {})) as {
        history: unknown[];
      };
      assert.equal(history.history.length, 3);
      const wrapper: ServerPlugin = {
        manifest: {
          name: "template-policy",
          version: "1.0.0",
          apiVersion: "^0.5.0",
          entities: [],
          actions: [],
          permissions: ["onboarding:run"],
          publishes: [],
          subscribes: [],
        },
        install({ actions }) {
          actions.override({
            plugin: "template-policy",
            action: "projects.onboarding.template",
            handler: async (_, _ctx, next) => ({
              ...OnboardingTemplate.parse(await next()),
              name: "Plugin wrap",
            }),
          });
        },
      };
      const wrapped = createPlatform(process.env["DATABASE_URL"]!, [
        ...defaultPlugins,
        wrapper,
      ]);
      try {
        const result = OnboardingTemplate.parse(
          await call(wrapped, servicePrincipal(organizationId, permissions))(
            "projects.onboarding.template",
            input,
          ),
        );
        assert.equal(result.name, "Plugin wrap");
        assert.equal(result.configuration?.revisionId, reverted.id);
      } finally {
        await wrapped.close();
      }
      const replacement: ServerPlugin = {
        ...wrapper,
        install({ actions }) {
          actions.override({
            plugin: "template-policy",
            action: "projects.onboarding.template",
            handler: async () => ({ ...content, name: "Replacement" }),
          });
        },
      };
      const replaced = createPlatform(process.env["DATABASE_URL"]!, [
        ...defaultPlugins,
        replacement,
      ]);
      try {
        const result = OnboardingTemplate.parse(
          await call(replaced, servicePrincipal(organizationId, permissions))(
            "projects.onboarding.template",
            input,
          ),
        );
        assert.equal(result.name, "Replacement");
        assert.equal(result.configuration, undefined);
      } finally {
        await replaced.close();
      }
    } finally {
      await fixture.close();
    }
  },
);

test(
  "upgrade preflight is read-only and invalid current configuration blocks before migrations",
  skipWithoutDatabase(),
  async () => {
    const fixture = await createTestPlatform({
      plugins: defaultPlugins,
      enableApps: ["crm"],
    });
    const { platform, organizationId } = fixture;
    try {
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      const revision = ConfigurationRevision.parse(
        await call(platform, owner.principal)(
          "projects.configuration.publish",
          { content, expectedRevision: null },
        ),
      );
      const host = { plugins: defaultPlugins, rolePermissions };
      const options = {
        enabledModules: [
          "crm",
          "projects",
          "support",
          "documents",
          "messaging",
        ],
      };
      const manifest = await captureInstallation(
        host,
        options,
        process.env["DATABASE_URL"]!,
      );
      assert.equal(
        (
          await checkUpgrade(
            manifest,
            host,
            options,
            process.env["DATABASE_URL"]!,
          )
        ).compatible,
        true,
      );
      await platform.db
        .transaction(async (tx) => {
          await tx.execute(
            sql`update configuration_revisions set schema_version = 99 where id = ${revision.id}`,
          );
          await assert.rejects(
            platform.configurations.plan(tx),
            /No configuration migration/,
          );
          // A pure migration plan may convert old revisions without writing them.
          const registry = new ConfigurationRegistry();
          registry.register("projects", {
            key: "projects.onboarding.template",
            schemaVersion: 100,
            schema: z.unknown(),
            migrate: (value) => value,
          });
          // Other tests on the shared database publish per-project workflows.
          registry.register("projects", {
            key: "projects.workflow",
            schemaVersion: 1,
            schema: z.unknown(),
            instances: true,
          });
          // Other modules' revisions in the shared test database are out of scope.
          const plan = await registry.plan(tx, ["projects"]);
          assert.ok(
            plan.some(
              (item) =>
                item.organizationId === organizationId &&
                item.schemaVersion === 100,
            ),
          );
          throw new Error("rollback-fixture");
        })
        .catch((error) => {
          if (error.message !== "rollback-fixture") throw error;
        });
      const after = await captureInstallation(
        host,
        options,
        process.env["DATABASE_URL"]!,
      );
      assert.deepEqual(after, manifest);
      const missing = {
        ...host,
        plugins: host.plugins.filter((p) => p.manifest.name !== "crm"),
      };
      assert.ok(
        (
          await checkUpgrade(
            manifest,
            missing,
            {
              ...options,
              enabledModules: options.enabledModules.filter(
                (name) => name !== "crm",
              ),
            },
            process.env["DATABASE_URL"]!,
          )
        ).errors.some((e) => e.includes("plugin removed: crm")),
      );
    } finally {
      await fixture.close();
    }
  },
);

test(
  "a schema conversion appends an audited revision and failed conversion runs no SQL migrations",
  skipWithoutDatabase(),
  async () => {
    const { publishConfiguration, currentConfiguration } =
      await import("@owneverything/core");
    const definition = (version: number, fail = false): ServerPlugin => ({
      manifest: {
        name: "migration-proof",
        version: `1.0.${version}`,
        apiVersion: "^0.5.0",
        actions: ["migration-proof.publish"],
        permissions: ["configuration:publish"],
        entities: [],
        subscribes: [],
        publishes: ["migration-proof.configuration.published"],
      },
      install({ actions, configurations, bus }) {
        const schema: z.ZodType =
          version === 1
            ? z.object({ title: z.string() })
            : z.object({ name: z.string() });
        configurations.register("migration-proof", {
          key: "migration-proof.template",
          schemaVersion: version,
          schema,
          ...(version === 1
            ? {}
            : {
                migrate: (value: unknown) => {
                  if (fail) throw new Error("cannot convert");
                  return {
                    name: z.object({ title: z.string() }).parse(value).title,
                  };
                },
              }),
        });
        actions.register("migration-proof", {
          name: "migration-proof.publish",
          description: "Test configuration migration",
          permission: "configuration:publish",
          mutation: true,
          input: schema,
          output: ConfigurationRevision,
          handler: (input, ctx) =>
            publishConfiguration(
              ctx,
              bus,
              "migration-proof.template",
              version,
              input,
              null,
            ),
        });
      },
    });
    const old = definition(1);
    const fixture = await createTestPlatform({
      plugins: [...defaultPlugins, old],
    });
    const { platform, organizationId } = fixture;
    const url = process.env["DATABASE_URL"]!;
    let migrated = false;
    const candidatePlugins = (fail: boolean) => [
      ...defaultPlugins.map((plugin) =>
        plugin.manifest.name === "projects"
          ? {
              ...plugin,
              migrate: async (
                ...args: Parameters<NonNullable<ServerPlugin["migrate"]>>
              ) => {
                migrated = true;
                await plugin.migrate!(...args);
              },
            }
          : plugin,
      ),
      definition(2, fail),
    ];
    try {
      const first = ConfigurationRevision.parse(
        await call(
          platform,
          servicePrincipal(organizationId, ["configuration:publish"]),
        )("migration-proof.publish", { title: "Keep me" }),
      );
      const bad = createPlatform(url, candidatePlugins(true));
      try {
        await assert.rejects(bad.migrate(), /cannot convert/);
        assert.equal(migrated, false);
      } finally {
        await bad.close();
      }
      const good = createPlatform(url, candidatePlugins(false));
      try {
        await good.migrate();
        const latest = await currentConfiguration(
          good.db,
          organizationId,
          "migration-proof.template",
        );
        assert.equal(latest?.revision, 2);
        assert.equal(latest?.schemaVersion, 2);
        assert.deepEqual(latest?.content, { name: "Keep me" });
        const [receipt] = await good.db.execute(
          sql`select * from action_receipts where organization_id = ${organizationId} and key = ${latest!.receiptKey}`,
        );
        assert.equal(receipt?.["action"], "configuration.migrate");
        await good.migrate();
        assert.deepEqual(
          await currentConfiguration(
            good.db,
            organizationId,
            "migration-proof.template",
          ),
          latest,
        );
        const [original] = await good.db.execute(
          sql`select content, schema_version from configuration_revisions where id = ${first.id}`,
        );
        assert.deepEqual(original?.["content"], { title: "Keep me" });
        assert.equal(original?.["schema_version"], 1);
      } finally {
        await good.close();
      }
    } finally {
      // This is synthetic schema-version fixture data, not a real installed plugin.
      await platform.db.execute(
        sql`delete from configuration_revisions where organization_id = ${organizationId}`,
      );
      await fixture.close();
    }
  },
);
