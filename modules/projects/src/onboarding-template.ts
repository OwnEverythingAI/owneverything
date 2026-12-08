import type { z } from "zod";
import type { OnboardingTemplateConfiguration } from "@owneverything/contracts";

export function standardOnboardingTemplate(
  companyName: string,
): z.infer<typeof OnboardingTemplateConfiguration> {
  return {
    key: "projects.standard-onboarding",
    version: "1",
    name: `${companyName.slice(0, 180)} · Onboarding`,
    description: "Customer onboarding from a won deal.",
    tasks: [
      {
        key: "kickoff",
        title: "Schedule the kickoff",
        description: "Confirm stakeholders, scope, and success criteria.",
        dueAfterDays: 2,
      },
      {
        key: "setup",
        title: "Complete customer setup",
        description: "Prepare access and the agreed configuration.",
        dueAfterDays: 7,
      },
      {
        key: "handoff",
        title: "Confirm the delivery handoff",
        description:
          "Review next steps and confirm ownership with the customer.",
        dueAfterDays: 14,
      },
    ],
  };
}
