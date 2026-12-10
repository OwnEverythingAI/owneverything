import { z } from "zod";
import { ConfigurationRevision } from "./configuration.ts";
import { Id } from "./entities.ts";
import { definePort } from "./ports.ts";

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

/**
 * One automation at a time (ADR 0075). The whole-list `publish` suits an
 * editor that already holds every rule. A caller that adds or changes one,
 * such as a member's AI client, names only that rule; the server publishes the
 * revision.
 */
const EventName = z
  .string()
  .min(1)
  .max(200)
  .describe("An event type from automations.event.list, such as crm.deal.won.");
const ActionName = z
  .string()
  .min(1)
  .max(200)
  .describe("An action name from automations.action.search, such as projects.task.create.");
const Conditions = z
  .array(AutomationCondition)
  .max(10)
  .describe(
    "Optional. The action runs only when every condition matches. Each compares one top-level field of the event.",
  );
const InputMappings = z
  .array(AutomationInputMapping)
  .max(30)
  .describe(
    "Builds the action's input. Each entry sets one top-level property from an event field ({property, field}) or to a fixed value ({property, value}). Set every required property.",
  );
const ExpectedRevision = z
  .number()
  .int()
  .positive()
  .describe("The revision that automations.automation.list returned.");

export const CreateAutomation = z.strictObject({
  name: automationFields.name,
  enabled: z.boolean().default(true),
  event: EventName,
  conditions: Conditions.default([]),
  action: ActionName,
  input: InputMappings.default([]),
});
export type CreateAutomation = z.infer<typeof CreateAutomation>;
/** Only the fields named change. */
export const UpdateAutomation = z.strictObject({
  id: z.uuid(),
  expectedRevision: ExpectedRevision,
  name: automationFields.name.optional(),
  enabled: z.boolean().optional(),
  event: EventName.optional(),
  conditions: Conditions.optional(),
  action: ActionName.optional(),
  input: InputMappings.optional(),
});
export type UpdateAutomation = z.infer<typeof UpdateAutomation>;
export const DeleteAutomation = z.strictObject({
  id: z.uuid(),
  expectedRevision: ExpectedRevision,
});
/** The rule as published and the revision that now holds it. */
export const PublishedAutomation = z.object({
  revision: z.number().int().positive(),
  automation: Automation,
});
export type PublishedAutomation = z.infer<typeof PublishedAutomation>;
export const DeletedAutomation = z.object({
  revision: z.number().int().positive(),
});
/** Published automations with who answers for each and how it ran in this revision. */
export const AutomationList = z.object({
  /** Null until something is published. Pass it as `expectedRevision`. */
  revision: z.number().int().positive().nullable(),
  automations: z.array(
    Automation.extend({
      /** Null when the responsible member has left the workspace. */
      responsibleMemberName: z.string().nullable(),
      runs: z.number().int().nonnegative(),
      failures: z.number().int().nonnegative(),
      lastError: z.string().nullable(),
    }),
  ),
});
export type AutomationList = z.infer<typeof AutomationList>;
export const AutomationEventList = z.object({
  events: AutomationCatalog.shape.events,
});
export const SearchAutomationActions = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe('Words from the action you want, such as "create task" or "ticket".'),
  limit: z.number().int().min(1).max(50).default(10),
});
export const AutomationActionSearch = z.object({
  actions: AutomationCatalog.shape.actions,
  /** How many actions matched; more than `actions` holds when the limit cut it. */
  total: z.number().int().nonnegative(),
});

/**
 * A request an automation left in the Approvals Inbox (ADR 0078), as core
 * knows it: the rule, and the retry key its call carried.
 */
export interface AutomationApprovalRequest {
  readonly organizationId: string;
  readonly automationId: string;
  readonly retryKey: string | null;
}
/**
 * Whether the rule that asked may still act. `ok` carries the rule's
 * responsible member and that member's permissions today.
 */
export type AutomationApprovalStanding =
  | {
      readonly ok: true;
      readonly responsibleMemberId: string;
      readonly permissions: readonly string[];
    }
  | { readonly ok: false; readonly reason: string };
export interface AutomationApprovalService {
  standing(
    db: unknown,
    request: AutomationApprovalRequest,
  ): Promise<AutomationApprovalStanding>;
}
/**
 * Core asks this before it runs an approved request from an automation, so a
 * rule that was removed, disabled or changed, or whose responsible member
 * lost access, cannot be approved into execution. Provided by the Automations
 * module; core refuses such an approval when nothing provides it.
 */
export const AutomationApprovalPort = definePort<AutomationApprovalService>(
  "automations.approval-standing",
  "experimental",
);
