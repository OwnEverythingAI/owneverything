import { z } from "zod";
import {
  ConfigurationRevision,
  OnboardingTemplateConfiguration,
  PublishOnboardingTemplate,
  RevertOnboardingTemplate,
  OnboardingConfigurationState,
} from "@owneverything/contracts";
import {
  configurationHistory,
  configurationRevision,
  currentConfiguration,
  publishConfiguration,
  requireWorkspaceMember,
  type ServerPlugin,
} from "@owneverything/core";
import { standardOnboardingTemplate } from "./onboarding-template.ts";

export const onboardingConfigurationKey = "projects.onboarding.template";
export function installOnboardingConfiguration({
  actions,
  bus,
  configurations,
}: Parameters<ServerPlugin["install"]>[0]) {
  configurations.register("projects", {
    key: onboardingConfigurationKey,
    schemaVersion: 1,
    schema: OnboardingTemplateConfiguration,
  });
  const base = {
    permission: "configuration:publish",
    authorize: async (
      _: unknown,
      ctx: import("@owneverything/core").ActionContext,
    ) => {
      await requireWorkspaceMember(ctx);
    },
  };
  actions.register("projects", {
    ...base,
    name: "projects.configuration.get",
    description:
      "Read the current onboarding template and configuration history.",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({ before: z.number().int().positive().optional() }),
    output: OnboardingConfigurationState,
    handler: async ({ before }, ctx) => {
      const current = await currentConfiguration(
        ctx.tx,
        ctx.organizationId,
        onboardingConfigurationKey,
      );
      return {
      current,
      configuredTemplate: current ? OnboardingTemplateConfiguration.parse(current.content) : standardOnboardingTemplate("Customer"),
      history: await configurationHistory(
        ctx.tx,
        ctx.organizationId,
        onboardingConfigurationKey,
        50,
        before,
      ),
      override:
        actions
          .describe()
          .find((a) => a.name === "projects.onboarding.template")?.override ??
        null,
      };
    },
  });
  actions.register("projects", {
    ...base,
    name: "projects.configuration.revision.get",
    description: "Read one retained onboarding-template revision in this workspace. Does not change current policy.",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({ id: z.uuid() }),
    output: ConfigurationRevision,
    handler: async ({ id }, ctx) => {
      const row = await configurationRevision(ctx.tx, ctx.organizationId, onboardingConfigurationKey, id);
      return { ...row, createdAt: row.createdAt.toISOString() };
    },
  });
  actions.register("projects", {
    ...base,
    name: "projects.configuration.preview",
    description:
      "Validate an unpublished onboarding template. Does not create a project or publish changes.",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: OnboardingTemplateConfiguration,
    output: OnboardingTemplateConfiguration,
    handler: async (input) => input,
  });
  actions.register("projects", {
    ...base,
    name: "projects.configuration.publish",
    description:
      "Publish an immutable onboarding template revision for future projects.",
    mutation: true,
    riskTier: "admin",
    input: PublishOnboardingTemplate,
    output: ConfigurationRevision,
    handler: (input, ctx) =>
      publishConfiguration(
        ctx,
        bus,
        onboardingConfigurationKey,
        1,
        input.content,
        input.expectedRevision,
      ),
  });
  actions.register("projects", {
    ...base,
    name: "projects.configuration.revert",
    description:
      "Publish an earlier onboarding template as a new revision, retaining history.",
    mutation: true,
    riskTier: "admin",
    input: RevertOnboardingTemplate,
    output: ConfigurationRevision,
    handler: async (input, ctx) => {
      const previous = await configurationRevision(
        ctx.tx,
        ctx.organizationId,
        onboardingConfigurationKey,
        input.revisionId,
      );
      // Revert validates against today's schema; old history is never rewritten.
      return publishConfiguration(
        ctx,
        bus,
        onboardingConfigurationKey,
        1,
        OnboardingTemplateConfiguration.parse(previous.content),
        input.expectedRevision,
      );
    },
  });
}
