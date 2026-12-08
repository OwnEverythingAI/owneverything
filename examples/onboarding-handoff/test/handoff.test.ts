import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { z } from "zod";
import {
  ChannelRecord,
  CompanyRecord,
  MessageView,
  ProjectRecord,
} from "@owneverything/contracts";
import { coreSchema } from "@owneverything/core";
import { setMembership } from "@owneverything/core/auth/admin";
import { corePlugins } from "@owneverything/host/server";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import { serverPlugin as messaging } from "@owneverything/mod-messaging/server";
import {
  call,
  composePlatform,
  createMember,
  createTestPlatform,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { serverPlugin, serviceId, permissions } from "../server.ts";

const plugins = [...corePlugins, crm, projects, messaging, serverPlugin];
test("plugin requires the public project and messaging capabilities", async () => {
  assert.throws(() => composePlatform([serverPlugin]), /Unknown action/);
  const p = composePlatform(plugins);
  try {
    assert.ok(p.actions.get("onboarding-handoff.deliver"));
  } finally {
    await p.close();
  }
});

test(
  "explicit grants, late delivery, retries, revocation, isolation and service identity",
  skipWithoutDatabase(),
  async () => {
    const {
      platform: p,
      organizationId: org,
      close,
    } = await createTestPlatform({ plugins, enableApps: ["crm", "messaging"] });
    try {
      const owner = await createMember(p, org, "owner");
      const viewer = await createMember(p, org, "viewer");
      const stranger = await createMember(p, org, "owner");
      const human = call(p, owner.principal);
      const principal = servicePrincipal(org, permissions, serviceId);
      const automated = call(p, principal);
      const company = CompanyRecord.parse(
        await human("crm.company.create", { name: "Example company" }),
      );
      const project = ProjectRecord.parse(
        await call(
          p,
          servicePrincipal(org, ["project:write", "onboarding:run"], "setup"),
        )("projects.project.create", {
          name: "Launch",
          companyId: company.id,
          onboarding: {
            eventId: randomUUID(),
            occurredAt: new Date().toISOString(),
            deal: {
              dealId: randomUUID(),
              customerId: company.id,
              valueMinor: 100,
              currency: "USD",
            },
            triggeredBy: owner.principal.actor,
            template: {
              key: "launch",
              version: "1",
              name: "Launch handoff",
              description: "Schedule the kickoff.",
              tasks: [
                {
                  key: "kickoff",
                  title: "Kickoff",
                  description: "",
                  dueAfterDays: null,
                },
              ],
            },
            assignments: {
              ownerId: owner.userId,
              taskAssignees: { kickoff: owner.userId },
            },
          },
        }),
      );
      let channel = ChannelRecord.parse(
        await human("messaging.channel.create", {
          name: "Launch",
          visibility: "private",
          projectId: project.id,
        }),
      );
      const list = async () =>
        z
          .array(MessageView)
          .parse(
            await human("messaging.message.list", { channelId: channel.id }),
          );
      await p.events.drain();
      assert.deepEqual(await list(), [], "No grant means no post");
      await expectActionError(
        automated("messaging.service.send", {
          channelId: channel.id,
          body: "Blocked",
        }),
        "NOT_FOUND",
      );
      const grant = {
        channelId: channel.id,
        serviceId,
        add: true,
        expectedVersion: channel.version,
      };
      await expectActionError(
        call(p, stranger.principal)("messaging.channel.service.set", grant),
        "NOT_FOUND",
      );
      await expectActionError(
        call(p, viewer.principal)("messaging.channel.service.set", grant),
        "FORBIDDEN",
      );
      channel = ChannelRecord.parse(
        await human("messaging.channel.service.set", grant),
      );
      await expectActionError(
        human("messaging.channel.service.set", grant),
        "CONFLICT",
      );
      await p.events.drain();
      const [post] = await list();
      assert.ok(post);
      assert.match(post.body, /Launch handoff/);
      assert.match(post.body, /Kickoff/);
      assert.equal(post.author.kind, "service");
      assert.equal(post.author.id, serviceId);
      assert.equal(post.authorName, `Service: ${serviceId}`);
      const key = `onboarding-handoff:${channel.id}:${project.id}`;
      await expectActionError(
        automated(
          "onboarding-handoff.deliver",
          { channelId: channel.id },
          "another-key",
        ),
        "INVALID_INPUT",
      );
      await Promise.all(
        Array.from({ length: 4 }, () =>
          automated(
            "onboarding-handoff.deliver",
            { channelId: channel.id },
            key,
          ),
        ),
      );
      await human("messaging.channel.share", {
        channelId: channel.id,
        userId: viewer.userId,
        add: true,
        expectedVersion: channel.version,
      });
      await p.events.drain();
      assert.equal(
        (await list()).length,
        1,
        "Repeated channel events do not duplicate the handoff",
      );
      assert.equal(
        (
          (await call(p, viewer.principal)("messaging.message.list", {
            channelId: channel.id,
          })) as unknown[]
        ).length,
        1,
      );
      for (const actor of [
        { ...principal, organizationId: randomUUID() },
        {
          ...principal,
          actor: { kind: "service" as const, id: "another-service" },
        },
        { ...principal, actor: { kind: "agent" as const, id: serviceId } },
        { ...owner.principal, permissions },
        { ...principal, permissions: [] },
      ])
        await assert.rejects(
          call(p, actor)("messaging.service.send", {
            channelId: channel.id,
            body: "Denied",
          }),
        );
      await assert.rejects(
        automated("messaging.message.list", { channelId: channel.id }),
        /permission/,
      );
      const wrongChannel = ChannelRecord.parse(
        await human("messaging.channel.create", {
          name: "Other",
          visibility: "workspace",
          projectId: project.id,
        }),
      );
      await expectActionError(
        automated("onboarding-handoff.deliver", { channelId: wrongChannel.id }),
        "NOT_FOUND",
      );
      const dm = ChannelRecord.parse(
        await human("messaging.direct.open", { userId: stranger.userId }),
      );
      await expectActionError(
        human("messaging.channel.service.set", {
          channelId: dm.id,
          serviceId,
          add: true,
          expectedVersion: dm.version,
        }),
        "FORBIDDEN",
      );
      channel = ChannelRecord.parse(
        await human("messaging.channel.get", { channelId: channel.id }),
      );
      channel = ChannelRecord.parse(
        await human("messaging.channel.service.set", {
          channelId: channel.id,
          serviceId,
          add: false,
          expectedVersion: channel.version,
        }),
      );
      await expectActionError(
        automated("onboarding-handoff.deliver", { channelId: channel.id }, key),
        "NOT_FOUND",
      );
      assert.deepEqual(await automated("messaging.service.channels", {}), []);
      await human("messaging.channel.service.set", {
        channelId: channel.id,
        serviceId,
        add: true,
        expectedVersion: channel.version,
      });
      await p.events.drain();
      assert.equal((await list()).length, 1, "Regrant preserves the receipt");
      await setMembership(p.db, org, owner.userId, "viewer");
      await expectActionError(
        automated("onboarding-handoff.deliver", { channelId: channel.id }, key),
        "NOT_FOUND",
      );
      assert.deepEqual(await automated("messaging.service.channels", {}), []);
      const outbox = (await p.db.select().from(coreSchema.outbox)).filter(
        (e) =>
          e.organizationId === org && e.type === "messaging.message.created",
      );
      assert.equal(outbox.length, 1);
      assert.ok(!JSON.stringify(outbox).includes("Schedule the kickoff"));
    } finally {
      await close();
    }
  },
);

test(
  "service sends authorize before overrides and replay, and roll back their message and event together",
  skipWithoutDatabase(),
  async () => {
    const {
      platform: p,
      organizationId: org,
      close,
    } = await createTestPlatform({ plugins, enableApps: ["crm", "messaging"] });
    try {
      const owner = await createMember(p, org, "owner");
      const human = call(p, owner.principal);
      const automated = call(p, servicePrincipal(org, permissions, serviceId));
      let channel = ChannelRecord.parse(
        await human("messaging.channel.create", {
          name: "Ordinary channel",
          visibility: "workspace",
        }),
      );
      channel = ChannelRecord.parse(
        await human("messaging.channel.service.set", {
          channelId: channel.id,
          serviceId,
          add: true,
          expectedVersion: channel.version,
        }),
      );
      await p.events.drain();
      assert.deepEqual(
        await human("messaging.message.list", { channelId: channel.id }),
        [],
        "Unlinked channel has no onboarding summary",
      );
      const input = { channelId: channel.id, body: "A service update" };
      const sent = await automated(
        "messaging.service.send",
        input,
        "one-update",
      );
      assert.deepEqual(
        await automated("messaging.service.send", input, "one-update"),
        sent,
      );
      p.actions.plugins.register({
        name: "service-policy",
        version: "1.0.0",
        apiVersion: "^0.5.0",
        permissions: ["messaging:automate"],
      });
      let calls = 0;
      p.actions.override({
        plugin: "service-policy",
        action: "messaging.service.send",
        handler: async (_, __, next) => {
          calls++;
          await next();
          throw new Error("Fail after inserting the message");
        },
      });
      await assert.rejects(
        automated("messaging.service.send", {
          ...input,
          body: "Must roll back",
        }),
        /Fail after inserting/,
      );
      assert.equal(calls, 1);
      assert.equal(
        (
          (await human("messaging.message.list", {
            channelId: channel.id,
          })) as unknown[]
        ).length,
        1,
      );
      const events = (await p.db.select().from(coreSchema.outbox)).filter(
        (e) =>
          e.organizationId === org && e.type === "messaging.message.created",
      );
      assert.equal(events.length, 1);
      await human("messaging.channel.service.set", {
        channelId: channel.id,
        serviceId,
        add: false,
        expectedVersion: channel.version,
      });
      await expectActionError(
        automated("messaging.service.send", input, "one-update"),
        "NOT_FOUND",
      );
      await expectActionError(
        automated("messaging.service.send", input),
        "NOT_FOUND",
      );
      assert.equal(
        calls,
        1,
        "Neither denied sends nor denied replays may reach the override",
      );
    } finally {
      await close();
    }
  },
);
