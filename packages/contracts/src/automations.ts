import { z } from "zod";
import { ConfigurationRevision } from "./configuration.ts";
import { Id } from "./entities.ts";

/**
 * Typed automations (ADR 0043): one published event, an AND-only list of
 * field comparisons over its payload, and one public action whose input is
 * built from payload fields and literals. There is no expression language,
 * branching, chaining or templating. Anything more is a plugin.
 */
export const automationsConfigurationKey = "automations.rules";

/** A top-level payload field or action input property name. */
export const AutomationField = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/, "expected a top-level field name");
export const AutomationLiteral = z.union([
  z.string().max(2000),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
export const AutomationCondition = z.union([
  z.strictObject({
    field: AutomationField,
    operator: z.enum(["equals", "notEquals"]),
    value: AutomationLiteral,
  }),
  z.strictObject({
    field: AutomationField,
    operator: z.enum(["greaterThan", "lessThan"]),
    value: z.number().finite(),
  }),
  z.strictObject({
    field: AutomationField,
    operator: z.literal("in"),
    values: z
      .array(z.union([z.string().max(2000), z.number().finite()]))
      .min(1)
      .max(50),
  }),
]);
export type AutomationCondition = z.infer<typeof AutomationCondition>;
/** One action input property, copied from a payload field or set to a literal. */
export const AutomationInputMapping = z.union([
  z.strictObject({ property: AutomationField, field: AutomationField }),
  z.strictObject({ property: AutomationField, value: AutomationLiteral }),
]);
export type AutomationInputMapping = z.infer<typeof AutomationInputMapping>;
const automationFields = {
  id: z.uuid(),
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean(),
  event: z.string().min(1).max(200),
  conditions: z.array(AutomationCondition).max(10),
  action: z.string().min(1).max(200),
  input: z.array(AutomationInputMapping).max(30),
};
/** What a person edits. The server assigns the responsible member. */
export const AutomationDraft = z.strictObject(automationFields);
export type AutomationDraft = z.infer<typeof AutomationDraft>;
/** A published automation. It runs with the responsible member's current permissions. */
export const Automation = z.strictObject({
  ...automationFields,
  responsibleMemberId: Id,
});
export type Automation = z.infer<typeof Automation>;
const uniqueIds = (
  value: { automations: { id: string }[] },
  ctx: z.RefinementCtx,
) => {
  const ids = value.automations.map((a) => a.id);
  if (new Set(ids).size !== ids.length)
    ctx.addIssue({ code: "custom", message: "Automation IDs must be unique" });
};
export const AutomationsConfiguration = z
  .strictObject({ automations: z.array(Automation).max(50) })
  .superRefine(uniqueIds);
export type AutomationsConfiguration = z.infer<typeof AutomationsConfiguration>;
export const AutomationsDraft = z
  .strictObject({ automations: z.array(AutomationDraft).max(50) })
  .superRefine(uniqueIds);
export type AutomationsDraft = z.infer<typeof AutomationsDraft>;
export const PublishAutomations = z.strictObject({
  content: AutomationsDraft,
  expectedRevision: z.number().int().positive().nullable(),
});
export const RevertAutomations = z.strictObject({
  revisionId: z.uuid(),
  expectedRevision: z.number().int().positive().nullable(),
});

/** JSON types a field accepts, derived from its JSON Schema; empty means unknown. */
export const AutomationFieldInfo = z.object({
  name: z.string(),
  types: z.array(z.string()),
  required: z.boolean(),
});
export type AutomationFieldInfo = z.infer<typeof AutomationFieldInfo>;
export const AutomationCatalog = z.object({
  events: z.array(
    z.object({ type: z.string(), fields: z.array(AutomationFieldInfo) }),
  ),
  actions: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      permission: z.string(),
      mutation: z.boolean(),
      properties: z.array(AutomationFieldInfo),
    }),
  ),
});
export type AutomationCatalog = z.infer<typeof AutomationCatalog>;
export const AutomationPreview = z.object({
  valid: z.boolean(),
  /** The content that would be published, with responsible members assigned. */
  content: AutomationsConfiguration,
  automations: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      event: z.object({ type: z.string(), resolved: z.boolean() }),
      action: z.object({
        name: z.string(),
        resolved: z.boolean(),
        mutation: z.boolean().nullable(),
      }),
      conditions: z.array(
        z.object({ field: z.string(), resolved: z.boolean() }),
      ),
      input: z.array(
        z.object({
          property: z.string(),
          source: z.string(),
          resolved: z.boolean(),
        }),
      ),
      responsibleMember: z.object({
        id: z.string(),
        name: z.string().nullable(),
        permitted: z.boolean(),
      }),
      issues: z.array(z.string()),
    }),
  ),
});
export type AutomationPreview = z.infer<typeof AutomationPreview>;
export const AutomationRun = z.object({
  id: z.uuid(),
  automationId: z.uuid(),
  revisionId: z.uuid(),
  eventId: z.string(),
  eventType: z.string(),
  action: z.string(),
  responsibleMemberId: z.string(),
  outcome: z.enum(["succeeded", "failed"]),
  error: z.string().nullable(),
  attempts: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AutomationRun = z.infer<typeof AutomationRun>;
export const AutomationStats = z.object({
  automationId: z.uuid(),
  revisionId: z.uuid(),
  runs: z.number().int().nonnegative(),
  failures: z.number().int().nonnegative(),
  lastError: z.string().nullable(),
  lastRunAt: z.string().nullable(),
});
export const AutomationsState = z.object({
  current: ConfigurationRevision.nullable(),
  content: AutomationsConfiguration,
  history: z.array(ConfigurationRevision),
  stats: z.array(AutomationStats),
  members: z.array(z.object({ id: z.string(), name: z.string() })),
});
