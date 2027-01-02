import { z } from "zod";
import {
  AutomationCondition,
  AutomationDraft,
  AutomationInputMapping,
  type AutomationCatalog,
  type AutomationFieldInfo,
  type EventDefinition,
  type ExternalDynamicEventSchema,
  type ExternalToolDescriptor,
  type IntegrationStarterRecipe,
  type PluginManifest,
} from "@owneverything/contracts";

/** Pure rule helpers: catalog, validation, condition evaluation and input mapping. */
type JsonSchema = Record<string, unknown>;
type DescribedAction = {
  name: string;
  description: string;
  permission: string;
  mutation: boolean;
  inputSchema: unknown;
  automationCallable?: boolean;
  governanceExcluded?: boolean;
};

export interface DynamicAutomationCatalogInput {
  readonly events?: readonly ExternalDynamicEventSchema[];
  readonly externalTools?: readonly ExternalToolDescriptor[];
}

export const EXTERNAL_TOOL_INVOKE_ACTION = "workspace.externalTool.invoke";
const EXTERNAL_TOOL_PERMISSION = "connection:manage";
/** Shown with an external tool whose calls an automation cannot make unreviewed. */
export const EXTERNAL_TOOL_APPROVAL_NOTE =
  "Needs approval: each call from an automation waits in the Approvals Inbox.";
const EXTERNAL_ACTION_PATTERN =
  /^ext\.([a-z][a-z0-9-]{1,62})\.([a-zA-Z0-9_-]{1,120})$/;

const StarterRecipeAutomationConfig = z.object({
  event: z.string().min(1).max(200),
  action: z.string().min(1).max(200),
  conditions: z.array(AutomationCondition).max(10).default([]),
  input: z.array(AutomationInputMapping).max(30).default([]),
  name: z.string().trim().min(1).max(120).optional(),
});

const SCALARS = ["string", "number", "integer", "boolean", "null"];
function schemaTypes(schema: unknown): string[] {
  if (!schema || typeof schema !== "object") return [];
  const s = schema as JsonSchema;
  if (typeof s["type"] === "string") return [s["type"]];
  if (Array.isArray(s["type"])) return s["type"].map(String);
  if ("const" in s) return [literalType(s["const"])];
  if (Array.isArray(s["enum"]))
    return [...new Set(s["enum"].map(literalType))];
  const members = (s["anyOf"] ?? s["oneOf"]) as unknown[] | undefined;
  if (Array.isArray(members)) {
    const all = members.map(schemaTypes);
    // One unknown member makes the whole field unknown.
    return all.some((t) => !t.length) ? [] : [...new Set(all.flat())];
  }
  return [];
}
function literalType(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "number")
    return Number.isInteger(value) ? "integer" : "number";
  if (Array.isArray(value)) return "array";
  return typeof value;
}
function fields(schema: unknown): AutomationFieldInfo[] | null {
  if (!schema || typeof schema !== "object") return null;
  const s = schema as JsonSchema;
  const properties = s["properties"];
  if (s["type"] !== "object" || !properties || typeof properties !== "object")
    return null;
  const required = Array.isArray(s["required"]) ? s["required"] : [];
  return Object.entries(properties as Record<string, unknown>)
    .map(([name, child]) => ({
      name,
      types: schemaTypes(child),
      required: required.includes(name),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Events must be declared in a composed manifest's `publishes` list and have a
 * typed payload supplied by the composition, or come from an installed
 * integration pack's dynamic inbound webhook schemas (`ext.<app>.<event>`).
 * Actions must take an object input and be automation-callable. The
 * automations module's own events and actions, non-`automationCallable`
 * actions, and `governanceExcluded` actions are never selectable.
 */
export function buildCatalog(
  described: readonly DescribedAction[],
  manifests: readonly PluginManifest[],
  definitions: readonly EventDefinition[],
  dynamic?: DynamicAutomationCatalogInput,
): AutomationCatalog {
  const declared = new Set(manifests.flatMap((m) => m.publishes));
  const events = new Map<string, AutomationFieldInfo[]>();
  for (const definition of definitions) {
    if (
      definition.type.startsWith("automations.") ||
      !declared.has(definition.type) ||
      events.has(definition.type)
    )
      continue;
    const payload = fields(
      z.toJSONSchema(definition.payload, { io: "output", unrepresentable: "any" }),
    );
    if (payload) events.set(definition.type, payload);
  }
  for (const dynamicEvent of dynamic?.events ?? []) {
    if (
      !dynamicEvent.eventType ||
      dynamicEvent.eventType.startsWith("automations.") ||
      events.has(dynamicEvent.eventType)
    )
      continue;
    const seenFields = new Set<string>();
    const dynamicFields: AutomationFieldInfo[] = [];
    for (const field of dynamicEvent.fields) {
      if (seenFields.has(field.name)) continue;
      seenFields.add(field.name);
      dynamicFields.push({
        name: field.name,
        types: [field.type],
        required: false,
      });
    }
    dynamicFields.sort((a, b) => a.name.localeCompare(b.name));
    events.set(dynamicEvent.eventType, dynamicFields);
  }

  const actions = new Map<string, AutomationCatalog["actions"][number]>();
  for (const action of described) {
    if (
      action.name.startsWith("automations.") ||
      action.automationCallable === false ||
      action.governanceExcluded === true ||
      actions.has(action.name)
    )
      continue;
    const properties = fields(action.inputSchema);
    if (!properties) continue;
    actions.set(action.name, {
      name: action.name,
      description: action.description,
      permission: action.permission,
      mutation: action.mutation,
      properties,
    });
  }
  for (const tool of dynamic?.externalTools ?? []) {
    if (tool.requiresReconfirmation === true) continue;
    const name = tool.canonicalName || `ext.${tool.appSlug}.${tool.toolName}`;
    if (!name.startsWith("ext.") || actions.has(name)) continue;
    const schema =
      tool.inputSchema &&
      typeof tool.inputSchema === "object" &&
      tool.inputSchema["type"] === "object" &&
      !("properties" in tool.inputSchema)
        ? { ...tool.inputSchema, properties: {} }
        : tool.inputSchema;
    const properties = fields(schema);
    if (!properties) continue;
    actions.set(name, {
      name,
      // A rule's call to an approve-by-default tool waits for a person (ADR 0078).
      description:
        tool.defaultApproval === "always_approve"
          ? `${tool.description} ${EXTERNAL_TOOL_APPROVAL_NOTE}`
          : tool.description,
      permission: EXTERNAL_TOOL_PERMISSION,
      mutation: true,
      properties,
    });
  }

  return {
    events: [...events]
      .map(([type, f]) => ({ type, fields: f }))
      .sort((a, b) => a.type.localeCompare(b.type)),
    actions: [...actions.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/**
 * The catalog's actions that hold every word of a query in their name or
 * description, in any letter case. Actions that change something come before
 * reads. Then the name decides: a word that is a whole part of the dotted name
 * counts twice a word found inside one, so "task create" finds
 * `projects.task.create` before `crm.deal.createTask`. Ties go by name.
 * `total` counts every match; `actions` holds at most `limit` of them.
 */
export function searchCatalogActions(
  actions: AutomationCatalog["actions"],
  query: string,
  limit: number,
): { actions: AutomationCatalog["actions"]; total: number } {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const nameScore = (name: string) => {
    const lower = name.toLowerCase();
    const parts = new Set(lower.split("."));
    return words.reduce(
      (score, word) => score + (parts.has(word) ? 2 : lower.includes(word) ? 1 : 0),
      0,
    );
  };
  const matches = actions
    .filter((a) => {
      const text = `${a.name} ${a.description}`.toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .sort(
      (a, b) =>
        Number(b.mutation) - Number(a.mutation) ||
        nameScore(b.name) - nameScore(a.name) ||
        a.name.localeCompare(b.name),
    );
  return { actions: matches.slice(0, limit), total: matches.length };
}

/** Parses `ext.<appSlug>.<toolName>` into its integration pack slug and tool name. */
export function parseExternalToolAction(
  action: string,
): { appSlug: string; toolName: string } | null {
  const match = EXTERNAL_ACTION_PATTERN.exec(action);
  if (!match) return null;
  return { appSlug: match[1]!, toolName: match[2]! };
}

export interface AutomationExecutionCall {
  readonly action: string;
  readonly input: Record<string, unknown>;
}

/**
 * Maps a matched automation rule into its executable action + input payload.
 * Built-in actions execute directly; external tool actions (`ext.<app>.<tool>`)
 * route through `workspace.externalTool.invoke` so two-phase out-of-transaction
 * execution, approvals, and audit receipts apply uniformly (ADR 0070 / 0072).
 */
export function buildAutomationExecutionCall(params: {
  readonly action: string;
  readonly input: Record<string, unknown>;
  readonly ruleName: string;
}): AutomationExecutionCall {
  if (!params.action.startsWith("ext.")) {
    return { action: params.action, input: params.input };
  }
  const parsed = parseExternalToolAction(params.action);
  if (!parsed) {
    throw new Error(`Invalid external tool action: ${params.action}`);
  }
  return {
    action: EXTERNAL_TOOL_INVOKE_ACTION,
    input: {
      appSlug: parsed.appSlug,
      toolName: parsed.toolName,
      input: params.input,
      reason: `Automation rule: ${params.ruleName}`.slice(0, 500),
    },
  };
}

/**
 * Converts a pack `starterRecipes` entry (`kind: "automation"`) into a
 * disabled-by-default `AutomationDraft` ready for validation and publication.
 */
export function automationDraftFromStarterRecipe(
  recipe: IntegrationStarterRecipe,
  id: string = crypto.randomUUID(),
): AutomationDraft {
  if (recipe.kind !== "automation") {
    throw new Error(
      `Starter recipe "${recipe.id}" has kind "${recipe.kind}", expected "automation"`,
    );
  }
  const config = StarterRecipeAutomationConfig.parse(recipe.config);
  return AutomationDraft.parse({
    id,
    name: config.name ?? recipe.name,
    enabled: false,
    event: config.event,
    conditions: config.conditions,
    action: config.action,
    input: config.input,
  });
}

/**
 * Best-effort draft builder for opening any automation starter recipe in the
 * editor (even when `config` only partially pre-fills event/action/inputs).
 * Always starts disabled (`enabled: false`).
 */
export function starterRecipeDraftForEditor(
  recipe: IntegrationStarterRecipe,
  id: string = crypto.randomUUID(),
): AutomationDraft {
  const cfg = recipe.config;
  const event = typeof cfg["event"] === "string" ? cfg["event"] : "";
  const action = typeof cfg["action"] === "string" ? cfg["action"] : "";
  const name =
    typeof cfg["name"] === "string" && cfg["name"].trim()
      ? cfg["name"].trim().slice(0, 120)
      : recipe.name;
  const conditions = z
    .array(AutomationCondition)
    .max(10)
    .safeParse(cfg["conditions"]);
  const input = z.array(AutomationInputMapping).max(30).safeParse(cfg["input"]);
  return {
    id,
    name,
    enabled: false,
    event,
    conditions: conditions.success ? conditions.data : [],
    action,
    input: input.success ? input.data : [],
  };
}

function compatible(source: string[], target: string[]) {
  if (!source.length || !target.length) return true;
  return source.some(
    (t) => target.includes(t) || (t === "integer" && target.includes("number")),
  );
}
const scalar = (types: string[]) =>
  !types.length || types.some((t) => SCALARS.includes(t));

export interface AutomationCheck {
  event: { type: string; resolved: boolean };
  action: { name: string; resolved: boolean; mutation: boolean | null };
  permission: string | null;
  conditions: { field: string; resolved: boolean }[];
  input: { property: string; source: string; resolved: boolean }[];
  issues: string[];
}

/** Composition-level validation. Membership and permissions are checked separately. */
export function checkAutomation(
  automation: AutomationDraft,
  catalog: AutomationCatalog,
): AutomationCheck {
  const issues: string[] = [];
  const event = catalog.events.find((e) => e.type === automation.event);
  const action = catalog.actions.find((a) => a.name === automation.action);
  if (!event)
    issues.push(
      `Event ${automation.event} is not published with a typed payload in this installation`,
    );
  if (!action)
    issues.push(`Action ${automation.action} is not available in this installation`);
  const eventField = (name: string) => event?.fields.find((f) => f.name === name);
  const conditions = automation.conditions.map((condition) => {
    const field = eventField(condition.field);
    let resolved = !!field;
    if (!field) {
      if (event)
        issues.push(`Event ${event.type} has no field ${condition.field}`);
    } else if (!scalar(field.types)) {
      resolved = false;
      issues.push(`Field ${condition.field} is not a single value and cannot be compared`);
    } else {
      const numeric =
        condition.operator === "greaterThan" || condition.operator === "lessThan";
      const values =
        condition.operator === "in" ? condition.values : [condition.value];
      const fits = numeric
        ? compatible(["integer"], field.types)
        : values.every((v) => compatible([literalType(v)], field.types));
      if (!fits) {
        resolved = false;
        issues.push(`The ${condition.operator} comparison does not match the type of ${condition.field}`);
      }
    }
    return { field: condition.field, resolved };
  });
  const seen = new Set<string>();
  const input = automation.input.map((mapping) => {
    const property = action?.properties.find((p) => p.name === mapping.property);
    const source = "field" in mapping ? `event.${mapping.field}` : "literal";
    let resolved = !!property;
    if (seen.has(mapping.property)) {
      resolved = false;
      issues.push(`Input ${mapping.property} is mapped more than once`);
    }
    seen.add(mapping.property);
    if (!property) {
      if (action) issues.push(`Action ${action.name} has no input ${mapping.property}`);
    } else if ("field" in mapping) {
      const field = eventField(mapping.field);
      if (!field) {
        resolved = false;
        if (event) issues.push(`Event ${event.type} has no field ${mapping.field}`);
      } else if (!compatible(field.types, property.types)) {
        resolved = false;
        issues.push(`Field ${mapping.field} does not match the type of input ${mapping.property}`);
      }
    } else if (!compatible([literalType(mapping.value)], property.types)) {
      resolved = false;
      issues.push(`The literal for ${mapping.property} does not match its type`);
    }
    return { property: mapping.property, source, resolved };
  });
  for (const property of action?.properties ?? [])
    if (property.required && !seen.has(property.name))
      issues.push(`Required input ${property.name} is not mapped`);
  return {
    event: { type: automation.event, resolved: !!event },
    action: {
      name: automation.action,
      resolved: !!action,
      mutation: action?.mutation ?? null,
    },
    permission: action?.permission ?? null,
    conditions,
    input,
    issues,
  };
}

function payloadValue(payload: unknown, field: string): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return undefined;
  return Object.hasOwn(payload, field)
    ? (payload as Record<string, unknown>)[field]
    : undefined;
}

/** AND of flat comparisons. Missing fields compare as null; non-scalar values never match. */
export function matches(
  conditions: readonly AutomationCondition[],
  payload: unknown,
): boolean {
  return conditions.every((condition) => {
    const value = payloadValue(payload, condition.field) ?? null;
    if (value !== null && typeof value === "object") return false;
    switch (condition.operator) {
      case "equals":
        return value === condition.value;
      case "notEquals":
        return value !== condition.value;
      case "greaterThan":
        return typeof value === "number" && value > condition.value;
      case "lessThan":
        return typeof value === "number" && value < condition.value;
      case "in":
        return (
          (typeof value === "string" || typeof value === "number") &&
          condition.values.includes(value)
        );
    }
  });
}

/** Missing payload fields are omitted so the action's own defaults apply. */
export function mapInput(
  mappings: readonly AutomationInputMapping[],
  payload: unknown,
): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const mapping of mappings) {
    const value =
      "field" in mapping ? payloadValue(payload, mapping.field) : mapping.value;
    if (value !== undefined) input[mapping.property] = value;
  }
  return input;
}

/** Stable JSON for comparing drafts; key order never matters. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export type AutomationStatusFilter = "all" | "enabled" | "disabled";

/** Each status count describes the results of switching to it with the current search. */
export function filterPublishedAutomations<
  T extends Pick<AutomationDraft, "name" | "event" | "action" | "enabled">,
>(
  rules: readonly T[],
  query: string,
  status: AutomationStatusFilter,
) {
  const needle = query.trim().toLowerCase();
  const counts = { all: 0, enabled: 0, disabled: 0 };
  const visible = rules.filter((rule) => {
    if (
      needle &&
      !rule.name.toLowerCase().includes(needle) &&
      !rule.event.toLowerCase().includes(needle) &&
      !rule.action.toLowerCase().includes(needle)
    ) return false;
    const ruleStatus = rule.enabled ? "enabled" : "disabled";
    counts.all++;
    counts[ruleStatus]++;
    return status === "all" || status === ruleStatus;
  });
  return { visible, counts };
}
