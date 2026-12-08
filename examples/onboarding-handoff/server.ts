import { z } from "zod";
import {
  ActionError,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import {
  ChannelId,
  ChannelRecord,
  MessageRecord,
  ProjectRecord,
  type EventDefinition,
} from "@owneverything/contracts";

export const serviceId = "onboarding-handoff";
export const events: readonly EventDefinition[] = [];
export const permissions = [
  "onboarding-handoff:deliver",
  "messaging:automate",
  "project:read",
] as const;
export const serverPlugin: ServerPlugin = {
  manifest: {
    name: serviceId,
    version: "1.0.0",
    apiVersion: "^0.5.0",
    description:
      "Post one onboarding handoff to each explicitly enabled project channel",
    entities: [],
    permissions: [...permissions],
    publishes: [],
    subscribes: ["projects.project.created", "messaging.channel.changed"],
    actions: ["onboarding-handoff.deliver"],
  },
  install({ actions, bus, execute }) {
    // Fail at composition time if the installation omitted a required capability.
    for (const name of [
      "projects.project.get",
      "messaging.service.channels",
      "messaging.service.channel",
      "messaging.service.send",
    ])
      actions.get(name);
    actions.register(serviceId, {
      name: "onboarding-handoff.deliver",
      description:
        "Deliver one immutable onboarding handoff to an explicitly granted project channel",
      permission: "onboarding-handoff:deliver",
      mutation: true,
      input: ChannelId,
      output: MessageRecord.nullable(),
      authorize: async (i, ctx) => {
        if (ctx.actor.kind !== "service" || ctx.actor.id !== serviceId)
          throw new ActionError(
            "FORBIDDEN",
            "Only the onboarding handoff service may deliver",
          );
        await actions.invoke("messaging.service.channel", i, ctx);
      },
      handler: async (i, ctx) => {
        const channel = ChannelRecord.parse(
          await actions.invoke("messaging.service.channel", i, ctx),
        );
        if (!channel.projectId) return null;
        if (
          ctx.receiptKey !==
          `onboarding-handoff:${channel.id}:${channel.projectId}`
        )
          throw new ActionError(
            "INVALID_INPUT",
            "Use the stable channel/project delivery retry key",
          );
        const project = ProjectRecord.nullable().parse(
          await actions.invoke(
            "projects.project.get",
            { id: channel.projectId },
            ctx,
          ),
        );
        if (!project?.onboarding) return null;
        const { template } = project.onboarding;
        // Use the immutable handoff snapshot, not editable project text. Keep the
        // summary bounded even for the largest allowed template (50 tasks).
        const body = [
          `Onboarding started: ${template.name}`,
          template.description,
          `Checklist: ${template.tasks.length} tasks`,
          ...template.tasks.slice(0, 8).map((task) => `• ${task.title}`),
          ...(template.tasks.length > 8
            ? ["Open the linked project for the full checklist."]
            : []),
          `Template: ${template.key} (${template.version})`,
        ]
          .filter(Boolean)
          .join("\n");
        return MessageRecord.parse(
          await actions.invoke(
            "messaging.service.send",
            { channelId: i.channelId, body },
            ctx,
          ),
        );
      },
    });
    async function deliver(
      organizationId: string,
      filter: { channelId?: string; projectId?: string },
    ) {
      const principal: Principal = {
        organizationId,
        actor: { kind: "service", id: serviceId },
        permissions,
      };
      let after: string | undefined;
      for (;;) {
        const channels = z
          .array(ChannelRecord)
          .parse(
            await execute(
              "messaging.service.channels",
              { ...filter, after, limit: 100 },
              principal,
            ),
          );
        for (const channel of channels) {
          if (!channel.projectId) continue;
          try {
            // Channel/project identity is stable across event IDs, grants, restarts
            // and retries. The runtime rechecks access before returning a receipt.
            await execute(
              "onboarding-handoff.deliver",
              { channelId: channel.id },
              principal,
              `onboarding-handoff:${channel.id}:${channel.projectId}`,
            );
          } catch (error) {
            // Revocation between discovery and delivery is an intentional no-op.
            if (!(error instanceof ActionError && error.code === "NOT_FOUND"))
              throw error;
          }
        }
        if (channels.length < 100) break;
        after = channels.at(-1)!.id;
      }
    }
    bus.subscribe("projects.project.created", async (event) => {
      const { projectId } = z
        .object({ projectId: z.uuid() })
        .parse(event.payload);
      await deliver(event.organizationId, { projectId });
    });
    // Catch up when a channel is created or its owner grants the service later.
    bus.subscribe("messaging.channel.changed", async (event) => {
      const { id } = z.object({ id: z.uuid() }).parse(event.payload);
      await deliver(event.organizationId, { channelId: id });
    });
  },
};
