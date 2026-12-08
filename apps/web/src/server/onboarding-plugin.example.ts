import {
  OnboardingAssignmentInput,
  OnboardingInput,
  OnboardingTemplate,
  PLUGIN_API_VERSION,
} from "@owneverything/contracts";
import type { ServerPlugin } from "@owneverything/core";

/** Install after Projects. Keep the assignee ID in customer configuration, not upstream source. */
export function onboardingExample(deliveryOwnerId: string): ServerPlugin {
  return {
    manifest: {
      name: "customer-onboarding",
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      permissions: ["onboarding:run"],
      entities: [],
      actions: [],
      publishes: [],
      subscribes: [],
    },
    install({ actions }) {
      actions.override({
        plugin: "customer-onboarding",
        action: "projects.onboarding.template",
        handler: async (input, _context, next) => {
          const event = OnboardingInput.parse(input);
          const standard = OnboardingTemplate.parse(await next());
          return {
            ...standard,
            key: "customer-onboarding.delivery",
            version: "1",
            tasks: [
              ...standard.tasks,
              {
                key: "success-review",
                title: "Review the customer’s success criteria",
                description:
                  event.deal.valueMinor >= 1_000_000
                    ? "Include the delivery lead in the review."
                    : "Confirm the agreed outcomes.",
                dueAfterDays: 21,
              },
            ],
          };
        },
      });
      actions.override({
        plugin: "customer-onboarding",
        action: "projects.onboarding.assign",
        handler: async (input) => {
          const { template } = OnboardingAssignmentInput.parse(input);
          return {
            ownerId: deliveryOwnerId,
            taskAssignees: Object.fromEntries(
              template.tasks.map((task) => [task.key, deliveryOwnerId]),
            ),
          };
        },
      });
    },
  };
}
