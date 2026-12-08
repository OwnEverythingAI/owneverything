import {
  PLUGIN_API_VERSION,
  TicketAssignmentInput,
  TicketRequest,
  TicketRoutingInput,
  TicketTemplate,
} from "@owneverything/contracts";
import type { ServerPlugin } from "@owneverything/core";

/** Install after Support; keep workspace user IDs in customer configuration. */
export function supportExample(onboardingOwnerId: string): ServerPlugin {
  return {
    manifest: {
      name: "customer-support",
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      permissions: ["support:write"],
      entities: [],
      actions: [],
      publishes: [],
      subscribes: [],
    },
    install({ actions }) {
      actions.override({
        plugin: "customer-support",
        action: "support.intake.template",
        handler: async (input, _ctx, next) => {
          const request = TicketRequest.parse(input);
          const standard = TicketTemplate.parse(await next());
          return {
            ...standard,
            key: "customer-support.intake",
            version: "1",
            description:
              request.description ||
              "Customer goal:\n\nCurrent blocker:\n\nNext step:",
            priority: request.projectId ? "high" : standard.priority,
          };
        },
      });
      actions.override({
        plugin: "customer-support",
        action: "support.intake.route",
        handler: async (input) => {
          const { projectId } = TicketRoutingInput.parse(input);
          return { queue: projectId ? "Onboarding" : "General" };
        },
      });
      actions.override({
        plugin: "customer-support",
        action: "support.intake.assign",
        handler: async (input) => {
          const { route } = TicketAssignmentInput.parse(input);
          return {
            assigneeId: route.queue === "Onboarding" ? onboardingOwnerId : null,
          };
        },
      });
    },
  };
}
