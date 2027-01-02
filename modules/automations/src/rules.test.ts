import { createHash, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  ConfigurationRegistry,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
  coreSchema,
  createDb,
  migrateCore,
  setWorkspaceAppEnabled,
  type ActionContext,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { workspacePlugin } from "@owneverything/core/workspace";
import {
  AutomationApprovalPort,
  BUNDLED_INTEGRATION_PACKS,
  ExternalToolPort,
  defineEvent,
  type ExternalDynamicEventSchema,
  type ExternalToolDescriptor,
  type ExternalToolService,
  type IntegrationStarterRecipe,
} from "@owneverything/contracts";
import { serviceId } from "./index.ts";
import {
  EXTERNAL_TOOL_APPROVAL_NOTE,
  EXTERNAL_TOOL_INVOKE_ACTION,
  automationDraftFromStarterRecipe,
  buildAutomationExecutionCall,
  buildCatalog,
  checkAutomation,
  filterPublishedAutomations,
  mapInput,
  matches,
  parseExternalToolAction,
  starterRecipeDraftForEditor,
} from "./rules.ts";
import { automationRetryKey, createAutomationsPlugin } from "./server.ts";

const happened = defineEvent(
  "demo.thing.happened",
  z.object({
    status: z.string(),
    amount: z.number().int(),
    flag: z.boolean(),
    tags: z.array(z.string()),
  }),
);
const catalog = buildCatalog(
  [
    {
      name: "demo.note.create",
      description: "Create a note",
      permission: "demo:write",
      mutation: true,
      inputSchema: z.toJSONSchema(
        z.strictObject({ title: z.string(), count: z.number().default(0) }),
        { io: "input" },
      ),
    },
    {
      name: "automations.configuration.publish",
      description: "Never selectable",
      permission: "configuration:publish",
      mutation: true,
      inputSchema: { type: "object", properties: {} },
    },
  ],
  [
    {
      name: "demo",
      version: "1.0.0",
      apiVersion: "*",
      entities: [],
      permissions: [],
      publishes: [happened.type],
      subscribes: [],
      actions: [],
    },
  ],
  [happened, defineEvent("other.undeclared", z.object({ id: z.string() }))],
);

test("the catalog lists declared typed events and object-input actions only", () => {
  assert.deepEqual(
    catalog.events.map((e) => e.type),
    ["demo.thing.happened"],
  );
  assert.deepEqual(
    catalog.actions.map((a) => a.name),
    ["demo.note.create"],
  );
  assert.deepEqual(
    catalog.actions[0]!.properties.map((p) => [p.name, p.required]),
    [
      ["count", false],
      ["title", true],
    ],
  );
});

test("each operator compares one top-level field; conditions are joined by AND", () => {
  const payload = { status: "won", amount: 50, flag: true, tags: ["a"] };
  const cases: [Parameters<typeof matches>[0], boolean][] = [
    [[{ field: "status", operator: "equals", value: "won" }], true],
    [[{ field: "status", operator: "equals", value: "lost" }], false],
    [[{ field: "status", operator: "notEquals", value: "lost" }], true],
    [[{ field: "flag", operator: "equals", value: true }], true],
    [[{ field: "amount", operator: "greaterThan", value: 49 }], true],
    [[{ field: "amount", operator: "greaterThan", value: 50 }], false],
    [[{ field: "amount", operator: "lessThan", value: 51 }], true],
    [[{ field: "status", operator: "lessThan", value: 51 }], false],
    [[{ field: "status", operator: "in", values: ["won", "open"] }], true],
    [[{ field: "amount", operator: "in", values: [1, 2] }], false],
    [[{ field: "missing", operator: "equals", value: null }], true],
    [[{ field: "tags", operator: "notEquals", value: "x" }], false],
    [
      [
        { field: "status", operator: "equals", value: "won" },
        { field: "amount", operator: "lessThan", value: 10 },
      ],
      false,
    ],
    [[], true],
  ];
  for (const [conditions, expected] of cases)
    assert.equal(matches(conditions, payload), expected, JSON.stringify(conditions));
});

test("inputs copy payload fields or literals and omit missing fields", () => {
  assert.deepEqual(
    mapInput(
      [
        { property: "title", field: "status" },
        { property: "count", value: 3 },
        { property: "other", field: "missing" },
      ],
      { status: "won" },
    ),
    { title: "won", count: 3 },
  );
});

test("validation reports unknown events, actions, fields, types and unmapped required inputs", () => {
  const base = {
    id: crypto.randomUUID(),
    name: "Note",
    enabled: true,
    event: "demo.thing.happened",
    conditions: [],
    action: "demo.note.create",
    input: [{ property: "title", field: "status" }],
  };
  assert.deepEqual(checkAutomation(base, catalog).issues, []);
  const issues = (overrides: object) =>
    checkAutomation({ ...base, ...overrides }, catalog).issues.join("\n");
  assert.match(issues({ event: "other.undeclared" }), /not published/);
  assert.match(issues({ action: "automations.configuration.publish" }), /not available/);
  assert.match(issues({ input: [] }), /Required input title/);
  assert.match(issues({ input: [{ property: "title", field: "nope" }] }), /no field nope/);
  assert.match(issues({ input: [{ property: "title", field: "amount" }] }), /does not match/);
  assert.match(
    issues({ input: [{ property: "title", value: "x" }, { property: "title", value: "y" }] }),
    /more than once/,
  );
  assert.match(
    issues({ conditions: [{ field: "status", operator: "greaterThan", value: 1 }] }),
    /does not match/,
  );
  assert.match(
    issues({ conditions: [{ field: "tags", operator: "equals", value: "a" }] }),
    /not a single value/,
  );
});

const dynamicDocumensoEvent: ExternalDynamicEventSchema = {
  eventType: "ext.documenso.document_signed",
  appSlug: "documenso",
  eventSlug: "document_signed",
  description: "Fired when a Documenso document is signed",
  fields: [
    { name: "document_id", type: "string" },
    { name: "signer_email", type: "string" },
    { name: "signer_name", type: "string" },
    { name: "signed_count", type: "number" },
    { name: "completed", type: "boolean" },
  ],
};

const listmonkAddSubscriberTool: ExternalToolDescriptor = {
  appId: crypto.randomUUID(),
  appSlug: "listmonk",
  appName: "Listmonk",
  toolName: "add_subscriber",
  canonicalName: "ext.listmonk.add_subscriber",
  mcpName: "ext__listmonk__add_subscriber",
  description: "Add a subscriber to a Listmonk mailing list",
  source: "http",
  riskTier: "external_effect",
  defaultApproval: "auto",
  inputSchema: {
    type: "object",
    properties: {
      email: { type: "string" },
      name: { type: "string" },
      list_id: { type: "integer" },
    },
    required: ["email", "list_id"],
  },
};

const driftedMcpTool: ExternalToolDescriptor = {
  appId: crypto.randomUUID(),
  appSlug: "calcom",
  appName: "Cal.com",
  toolName: "cancel_booking",
  canonicalName: "ext.calcom.cancel_booking",
  mcpName: "ext__calcom__cancel_booking",
  description: "Cancel a booking (drifted)",
  source: "mcp",
  riskTier: "external_effect",
  defaultApproval: "always_approve",
  inputSchema: {
    type: "object",
    properties: { bookingId: { type: "string" } },
    required: ["bookingId"],
  },
  requiresReconfirmation: true,
};

const zeroPropExternalTool: ExternalToolDescriptor = {
  appId: crypto.randomUUID(),
  appSlug: "n8n",
  appName: "n8n",
  toolName: "trigger_sync",
  canonicalName: "ext.n8n.trigger_sync",
  mcpName: "ext__n8n__trigger_sync",
  description: "Trigger an n8n workflow",
  source: "http",
  riskTier: "external_effect",
  defaultApproval: "auto",
  inputSchema: { type: "object" },
};

test("buildCatalog merges dynamic ext.* events and enabled external tools cleanly", () => {
  const dynamicCatalog = buildCatalog(
    [
      {
        name: "projects.task.create",
        description: "Create a project task",
        permission: "projects:write",
        mutation: true,
        inputSchema: z.toJSONSchema(
          z.strictObject({
            projectId: z.string(),
            title: z.string(),
            description: z.string().optional(),
          }),
          { io: "input" },
        ),
      },
    ],
    [
      {
        name: "demo",
        version: "1.0.0",
        apiVersion: "*",
        entities: [],
        permissions: [],
        publishes: [happened.type],
        subscribes: [],
        actions: [],
      },
    ],
    [happened],
    {
      events: [
        dynamicDocumensoEvent,
        // Duplicate dynamic event should be skipped cleanly.
        { ...dynamicDocumensoEvent, fields: [{ name: "ignored", type: "string" }] },
        // Duplicate against static event should be skipped cleanly.
        {
          eventType: happened.type,
          appSlug: "demo",
          eventSlug: "thing_happened",
          fields: [{ name: "ignored", type: "string" }],
        },
      ],
      externalTools: [
        listmonkAddSubscriberTool,
        // Duplicate tool should be skipped cleanly.
        { ...listmonkAddSubscriberTool, description: "Duplicate" },
        // Tools requiring owner re-confirmation after MCP drift must be excluded.
        driftedMcpTool,
        // Object schema without explicit properties key should still expose empty properties.
        zeroPropExternalTool,
      ],
    },
  );

  assert.deepEqual(
    dynamicCatalog.events.map((e) => e.type),
    ["demo.thing.happened", "ext.documenso.document_signed"],
  );
  const documensoEvent = dynamicCatalog.events.find(
    (e) => e.type === "ext.documenso.document_signed",
  )!;
  assert.deepEqual(documensoEvent.fields, [
    { name: "completed", types: ["boolean"], required: false },
    { name: "document_id", types: ["string"], required: false },
    { name: "signed_count", types: ["number"], required: false },
    { name: "signer_email", types: ["string"], required: false },
    { name: "signer_name", types: ["string"], required: false },
  ]);

  assert.deepEqual(
    dynamicCatalog.actions.map((a) => a.name),
    [
      "ext.listmonk.add_subscriber",
      "ext.n8n.trigger_sync",
      "projects.task.create",
    ],
  );
  const listmonkAction = dynamicCatalog.actions.find(
    (a) => a.name === "ext.listmonk.add_subscriber",
  )!;
  assert.equal(listmonkAction.permission, "connection:manage");
  assert.equal(listmonkAction.mutation, true);
  assert.equal(
    listmonkAction.description,
    "Add a subscriber to a Listmonk mailing list",
  );
  assert.deepEqual(listmonkAction.properties, [
    { name: "email", types: ["string"], required: true },
    { name: "list_id", types: ["integer"], required: true },
    { name: "name", types: ["string"], required: false },
  ]);

  const n8nAction = dynamicCatalog.actions.find(
    (a) => a.name === "ext.n8n.trigger_sync",
  )!;
  assert.deepEqual(n8nAction.properties, []);

  // An approve-by-default tool says so where a rule's action is chosen (ADR 0078).
  const gated = buildCatalog([], [], [], {
    externalTools: [
      { ...listmonkAddSubscriberTool, defaultApproval: "always_approve" },
    ],
  }).actions[0]!;
  assert.equal(
    gated.description,
    `Add a subscriber to a Listmonk mailing list ${EXTERNAL_TOOL_APPROVAL_NOTE}`,
  );
});

test("checkAutomation accepts ext.* trigger rules targeting both core and external tool actions", () => {
  const dynamicCatalog = buildCatalog(
    [
      {
        name: "projects.task.create",
        description: "Create a project task",
        permission: "projects:write",
        mutation: true,
        inputSchema: z.toJSONSchema(
          z.strictObject({
            projectId: z.string(),
            title: z.string(),
            description: z.string().optional(),
          }),
          { io: "input" },
        ),
      },
    ],
    [],
    [],
    {
      events: [dynamicDocumensoEvent],
      externalTools: [listmonkAddSubscriberTool],
    },
  );

  // Rule 1: ext.* webhook event -> built-in core action (`projects.task.create`)
  const toCoreRule = {
    id: crypto.randomUUID(),
    name: "Create onboarding task on signed contract",
    enabled: true,
    event: "ext.documenso.document_signed",
    conditions: [
      { field: "completed", operator: "equals" as const, value: true },
      { field: "signed_count", operator: "greaterThan" as const, value: 0 },
    ],
    action: "projects.task.create",
    input: [
      { property: "projectId", value: "proj_123" },
      { property: "title", field: "signer_name" },
      { property: "description", field: "document_id" },
    ],
  };
  const coreCheck = checkAutomation(toCoreRule, dynamicCatalog);
  assert.deepEqual(coreCheck.issues, []);
  assert.equal(coreCheck.event.resolved, true);
  assert.equal(coreCheck.action.resolved, true);
  assert.equal(coreCheck.permission, "projects:write");

  // Rule 2: ext.* webhook event -> external tool action (`ext.listmonk.add_subscriber`)
  const toExternalRule = {
    id: crypto.randomUUID(),
    name: "Subscribe signer to Listmonk updates",
    enabled: true,
    event: "ext.documenso.document_signed",
    conditions: [{ field: "completed", operator: "equals" as const, value: true }],
    action: "ext.listmonk.add_subscriber",
    input: [
      { property: "email", field: "signer_email" },
      { property: "name", field: "signer_name" },
      { property: "list_id", value: 42 },
    ],
  };
  const externalCheck = checkAutomation(toExternalRule, dynamicCatalog);
  assert.deepEqual(externalCheck.issues, []);
  assert.equal(externalCheck.event.resolved, true);
  assert.equal(externalCheck.action.resolved, true);
  assert.equal(externalCheck.action.mutation, true);
  assert.equal(externalCheck.permission, "connection:manage");

  // Missing required property on external tool action is still rejected
  const missingRequired = checkAutomation(
    {
      ...toExternalRule,
      input: [{ property: "email", field: "signer_email" }],
    },
    dynamicCatalog,
  );
  assert.match(missingRequired.issues.join("\n"), /Required input list_id/);

  // Type mismatch between ext.* event field and external tool input is rejected
  const typeMismatch = checkAutomation(
    {
      ...toExternalRule,
      input: [
        { property: "email", field: "completed" },
        { property: "list_id", value: 42 },
      ],
    },
    dynamicCatalog,
  );
  assert.match(typeMismatch.issues.join("\n"), /does not match/);

  // Runtime condition evaluation & input mapping work identically on flat ext.* payloads
  const payload = {
    document_id: "doc_99",
    signer_email: "alex@example.com",
    signer_name: "Alex Rivera",
    signed_count: 2,
    completed: true,
  };
  assert.equal(matches(toExternalRule.conditions, payload), true);
  assert.deepEqual(mapInput(toExternalRule.input, payload), {
    email: "alex@example.com",
    name: "Alex Rivera",
    list_id: 42,
  });
});

test("buildAutomationExecutionCall maps ext.<app>.<tool> actions into workspace.externalTool.invoke", () => {
  assert.deepEqual(parseExternalToolAction("ext.listmonk.add_subscriber"), {
    appSlug: "listmonk",
    toolName: "add_subscriber",
  });
  assert.equal(parseExternalToolAction("projects.task.create"), null);
  assert.equal(parseExternalToolAction("ext.invalid"), null);

  // Built-in actions pass through untouched
  assert.deepEqual(
    buildAutomationExecutionCall({
      action: "projects.task.create",
      input: { projectId: "p1", title: "Follow up" },
      ruleName: "Follow up on signed contract",
    }),
    {
      action: "projects.task.create",
      input: { projectId: "p1", title: "Follow up" },
    },
  );

  // External tool actions route through workspace.externalTool.invoke
  assert.deepEqual(
    buildAutomationExecutionCall({
      action: "ext.listmonk.add_subscriber",
      input: { email: "alex@example.com", list_id: 42 },
      ruleName: "Subscribe signer to Listmonk",
    }),
    {
      action: EXTERNAL_TOOL_INVOKE_ACTION,
      input: {
        appSlug: "listmonk",
        toolName: "add_subscriber",
        input: { email: "alex@example.com", list_id: 42 },
        reason: "Automation rule: Subscribe signer to Listmonk",
      },
    },
  );

  assert.throws(
    () =>
      buildAutomationExecutionCall({
        action: "ext.bad",
        input: {},
        ruleName: "Broken rule",
      }),
    /Invalid external tool action/,
  );
});

test("starter recipe helpers build disabled-by-default AutomationDrafts", () => {
  const recipe: IntegrationStarterRecipe = {
    id: "sync-signed-to-listmonk",
    kind: "automation",
    name: "Add signer to newsletter",
    description: "Adds completed Documenso signers to Listmonk.",
    enabledByDefault: false,
    config: {
      event: "ext.documenso.document_signed",
      conditions: [{ field: "completed", operator: "equals", value: true }],
      action: "ext.listmonk.add_subscriber",
      input: [
        { property: "email", field: "signer_email" },
        { property: "list_id", value: 1 },
      ],
    },
  };

  const id = crypto.randomUUID();
  const draft = automationDraftFromStarterRecipe(recipe, id);
  assert.deepEqual(draft, {
    id,
    name: "Add signer to newsletter",
    enabled: false,
    event: "ext.documenso.document_signed",
    conditions: [{ field: "completed", operator: "equals", value: true }],
    action: "ext.listmonk.add_subscriber",
    input: [
      { property: "email", field: "signer_email" },
      { property: "list_id", value: 1 },
    ],
  });

  // Agent role recipes are rejected by the automation starter recipe helper
  assert.throws(
    () =>
      automationDraftFromStarterRecipe({
        id: "triage-role",
        kind: "agent_role",
        name: "Triage agent",
        description: "",
        enabledByDefault: false,
        config: {},
      }),
    /expected "automation"/,
  );

  // Partial starter recipes still open cleanly in the editor as disabled drafts
  const partialDraft = starterRecipeDraftForEditor(
    {
      id: "partial-recipe",
      kind: "automation",
      name: "Handle signed document",
      description: "",
      enabledByDefault: false,
      config: { event: "ext.documenso.document_signed" },
    },
    id,
  );
  assert.deepEqual(partialDraft, {
    id,
    name: "Handle signed document",
    enabled: false,
    event: "ext.documenso.document_signed",
    conditions: [],
    action: "",
    input: [],
  });
});

test("createAutomationsPlugin resolves ExternalToolPort dynamically and dispatches ext.* events via workspace.externalTool.invoke", async () => {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const configurations = new ConfigurationRegistry();
  const attributes = new AttributeRegistry(plugins);
  const bus = new InMemoryEventBus();
  const ports = new PortRegistry(plugins);

  const plugin = createAutomationsPlugin({
    rolePermissions: {
      owner: ["automations:read", "configuration:publish", "connection:manage"],
      editor: ["automations:read", "connection:manage"],
      viewer: [],
    },
    events: [happened],
  });
  plugins.register(plugin.manifest);
  plugins.register({
    name: "stub-remote",
    version: "1.0.0",
    apiVersion: "*",
    entities: [],
    permissions: [],
    actions: [],
    publishes: [],
    subscribes: [],
    provides: [ExternalToolPort.key],
  });

  const externalToolService: ExternalToolService = {
    listEnabledTools: async () => [listmonkAddSubscriberTool, driftedMcpTool],
    findTool: async () => listmonkAddSubscriberTool,
    executeReadTool: async () => ({ ok: true, result: {} }),
    enqueueWriteExecutionInTx: async () => {
      throw new Error("not used in unit test");
    },
    getExecutionStatus: async () => null,
    listDynamicAutomationEvents: async () => [dynamicDocumensoEvent],
  };
  ports.provide("stub-remote", ExternalToolPort, externalToolService);

  const executed: {
    action: string;
    input: unknown;
    principal: Principal;
    idempotencyKey?: string;
  }[] = [];
  const automationId = crypto.randomUUID();
  const revisionId = crypto.randomUUID();
  const eventId = crypto.randomUUID();
  const orgId = "org_test";
  const memberId = "usr_owner";

  plugin.install({
    actions,
    configurations,
    attributes,
    bus,
    ports,
    execute: async (action, input, principal, idempotencyKey) => {
      executed.push({
        action,
        input,
        principal,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });
      if (action === "automations.dispatch.match") {
        return [
          {
            automationId,
            revisionId,
            name: "Subscribe signer to Listmonk",
            action: "ext.listmonk.add_subscriber",
            input: { email: "alex@example.com", list_id: 7 },
            responsibleMemberId: memberId,
            permissions: ["connection:manage"],
            blocked: null,
          },
        ];
      }
      if (action === "automations.run.record") {
        return { recorded: true };
      }
      return { status: "queued", executionId: crypto.randomUUID() };
    },
  });

  // 1. automations.catalog merges dynamic ext.* events and enabled tools via ExternalToolPort
  const catalogAction = actions.get("automations.catalog");
  const ctx = {
    organizationId: orgId,
    actor: { kind: "user", id: memberId },
    permissions: ["automations:read"],
    tx: {} as ActionContext["tx"],
  } satisfies ActionContext;
  const result = (await catalogAction.handler({}, ctx)) as ReturnType<
    typeof buildCatalog
  >;
  assert.deepEqual(
    result.events.map((e) => e.type),
    ["ext.documenso.document_signed"],
  );
  assert.deepEqual(
    result.actions.map((a) => a.name),
    ["ext.listmonk.add_subscriber"],
  );
  // An AI client reads the two small parts; the whole catalog is the editor's.
  assert.deepEqual(
    await actions.get("automations.event.list").handler({}, ctx),
    { events: result.events },
  );
  assert.deepEqual(
    await actions
      .get("automations.action.search")
      .handler({ query: "subscriber", limit: 10 }, ctx),
    { actions: result.actions, total: 1 },
  );
  const callable = new Map(
    actions.describe().map((a) => [a.name, a.personalAiCallable]),
  );
  for (const name of [
    "automations.catalog",
    "automations.configuration.get",
    "automations.configuration.preview",
    "automations.configuration.publish",
    "automations.configuration.revert",
  ])
    assert.equal(callable.get(name), false, name);
  for (const name of [
    "automations.event.list",
    "automations.action.search",
    "automations.automation.list",
    "automations.automation.create",
    "automations.automation.update",
    "automations.automation.delete",
    "automations.run.list",
  ])
    assert.equal(callable.get(name), true, name);
  // An Autonomous Agent still cannot publish a rule.
  assert.equal(
    actions.describe().find((a) => a.name === "automations.automation.create")
      ?.agentInvocable,
    false,
  );

  // 2. ext.* event on the EventBus dispatches ext.listmonk.add_subscriber through workspace.externalTool.invoke
  await bus.publish({
    id: eventId,
    type: "ext.documenso.document_signed",
    organizationId: orgId,
    aggregateId: "doc_1",
    occurredAt: new Date().toISOString(),
    actor: { kind: "service", id: "webhook:documenso" },
    payload: { signer_email: "alex@example.com", completed: true },
  });

  assert.equal(executed.length, 3);
  assert.equal(executed[0]!.action, "automations.dispatch.match");
  assert.equal(executed[1]!.action, EXTERNAL_TOOL_INVOKE_ACTION);
  assert.deepEqual(executed[1]!.input, {
    appSlug: "listmonk",
    toolName: "add_subscriber",
    input: { email: "alex@example.com", list_id: 7 },
    reason: "Automation rule: Subscribe signer to Listmonk",
  });
  assert.deepEqual(executed[1]!.principal, {
    organizationId: orgId,
    actor: {
      kind: "user",
      id: memberId,
      automation: { id: automationId, revisionId },
    },
    permissions: ["connection:manage"],
  });
  assert.equal(
    executed[1]!.idempotencyKey,
    automationRetryKey(automationId, revisionId, eventId),
  );
  assert.equal(executed[2]!.action, "automations.run.record");
  assert.deepEqual(
    (executed[2]!.input as { action: string; outcome: string; error: string | null })
      .action,
    "ext.listmonk.add_subscriber",
  );
  assert.equal(
    (executed[2]!.input as { outcome: string }).outcome,
    "succeeded",
  );
});

test("every bundled pack's automation recipes parse with the runtime's schema and use an event and fields the pack declares", () => {
  let recipes = 0;
  for (const pack of Object.values(BUNDLED_INTEGRATION_PACKS)) {
    const declared = new Map<string, Set<string>>();
    for (const webhook of pack.inbound?.webhooks ?? [])
      for (const event of webhook.events)
        declared.set(
          `ext.${pack.id}.${event.eventSlug}`,
          new Set(Object.keys(event.extract)),
        );
    const tools = new Set(
      (pack.outbound?.httpTools ?? []).map((t) => `ext.${pack.id}.${t.name}`),
    );
    for (const recipe of pack.starterRecipes ?? []) {
      if (recipe.kind !== "automation") continue;
      recipes += 1;
      const where = `${pack.id} recipe "${recipe.id}"`;
      // A recipe written with keys the runtime does not read has no `event`
      // or `action` and is refused here, instead of opening as a blank draft.
      const draft = automationDraftFromStarterRecipe(recipe);
      assert.deepEqual(
        starterRecipeDraftForEditor(recipe, draft.id),
        draft,
        `${where} must open in the editor as the same draft`,
      );
      const fields = declared.get(draft.event);
      assert.ok(fields, `${where} names an event the pack does not declare: ${draft.event}`);
      for (const condition of draft.conditions)
        assert.ok(
          fields.has(condition.field),
          `${where} compares ${condition.field}, which ${draft.event} does not carry`,
        );
      assert.ok(draft.input.length > 0, `${where} must map at least one input`);
      for (const mapping of draft.input)
        if ("field" in mapping)
          assert.ok(
            fields.has(mapping.field),
            `${where} maps ${mapping.field}, which ${draft.event} does not carry`,
          );
      if (draft.action.startsWith("ext."))
        assert.ok(tools.has(draft.action), `${where} calls a tool the pack does not declare: ${draft.action}`);
    }
  }
  assert.ok(recipes >= 4, "expected the bundled automation recipes to be checked");
});

test("buildCatalog and checkAutomation exclude non-automationCallable and governanceExcluded actions", () => {
  const filteredCatalog = buildCatalog(
    [
      {
        name: "demo.note.create",
        description: "Create a note",
        permission: "demo:write",
        mutation: true,
        automationCallable: true,
        governanceExcluded: false,
        inputSchema: {
          type: "object",
          properties: { title: { type: "string" } },
          required: ["title"],
        },
      },
      {
        name: "workspace.approval.approve",
        description: "Approve a pending approval",
        permission: "approval:manage",
        mutation: true,
        automationCallable: false,
        governanceExcluded: true,
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
      {
        name: "workspace.approval.policy.publish",
        description: "Publish workspace approval policy",
        permission: "configuration:publish",
        mutation: true,
        automationCallable: false,
        governanceExcluded: true,
        inputSchema: {
          type: "object",
          properties: { content: { type: "object" } },
          required: ["content"],
        },
      },
      {
        name: "demo.admin.reset",
        description: "Admin-only reset",
        permission: "demo:admin",
        mutation: true,
        automationCallable: false,
        inputSchema: {
          type: "object",
          properties: { confirm: { type: "boolean" } },
          required: ["confirm"],
        },
      },
      {
        name: "demo.internal.governance",
        description: "Governance excluded internal step",
        permission: "demo:write",
        mutation: true,
        governanceExcluded: true,
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
    ],
    [
      {
        name: "demo",
        version: "1.0.0",
        apiVersion: "*",
        entities: [],
        permissions: [],
        publishes: [happened.type],
        subscribes: [],
        actions: [],
      },
    ],
    [happened],
  );

  assert.deepEqual(
    filteredCatalog.actions.map((a) => a.name),
    ["demo.note.create"],
  );

  for (const blockedAction of [
    "workspace.approval.approve",
    "workspace.approval.policy.publish",
    "demo.admin.reset",
    "demo.internal.governance",
  ]) {
    const check = checkAutomation(
      {
        id: crypto.randomUUID(),
        name: `Rule targeting ${blockedAction}`,
        enabled: true,
        event: happened.type,
        conditions: [],
        action: blockedAction,
        input: [],
      },
      filteredCatalog,
    );
    assert.equal(check.action.resolved, false, blockedAction);
    assert.match(check.issues.join("\n"), /not available/, blockedAction);
  }
});

test(
  "workspace.approval.* and workspace.approval.policy.publish are excluded from automation catalog, creation, dispatch, and execution",
  { skip: !process.env["DATABASE_URL"] },
  async () => {
    const connection = createDb(process.env["DATABASE_URL"]!);
    try {
      await migrateCore(connection.db);
      const plugins = new PluginRegistry();
      const actions = new ActionRegistry(plugins);
      const configurationsRegistry = new ConfigurationRegistry();
      const attributes = new AttributeRegistry(plugins);
      const bus = new InMemoryEventBus();
      const ports = new PortRegistry(plugins);

      const automations = createAutomationsPlugin({
        rolePermissions: {
          owner: [
            "automations:read",
            "configuration:publish",
            "approval:read",
            "approval:manage",
          ],
          editor: ["automations:read", "approval:read"],
          viewer: [],
        },
        events: [happened],
      });
      const demoPlugin: ServerPlugin = {
        manifest: {
          name: "demo",
          version: "1.0.0",
          apiVersion: "*",
          entities: [],
          permissions: ["demo:write"],
          publishes: [happened.type],
          subscribes: [],
          actions: ["demo.note.create"],
        },
        install(ctx: Parameters<typeof automations.install>[0]) {
          ctx.actions.register("demo", {
            name: "demo.note.create",
            description: "Create a note",
            permission: "demo:write",
            mutation: true,
            input: z.strictObject({ title: z.string() }),
            output: z.strictObject({ ok: z.literal(true) }),
            handler: async () => ({ ok: true as const }),
          });
        },
      };

      const runtime = new ActionRuntime(
        connection.db,
        actions,
        bus,
        ports,
      );
      for (const plugin of [workspacePlugin, automations, demoPlugin]) {
        plugins.register(plugin.manifest);
      }
      for (const plugin of [workspacePlugin, automations, demoPlugin]) {
        await plugin.migrate?.(connection.db);
      }
      for (const plugin of [workspacePlugin, automations, demoPlugin]) {
        plugin.install({
          actions,
          configurations: configurationsRegistry,
          attributes,
          bus,
          ports,
          execute: (action, input, principal, idempotencyKey) =>
            runtime.execute(action, input, principal, idempotencyKey),
        });
      }

      const orgId = `auto-gov-${randomUUID()}`;
      const ownerId = `usr-owner-${randomUUID()}`;
      try {
        const now = new Date();
      await connection.db.insert(coreSchema.user).values({
        id: ownerId,
        name: "Owner",
        email: `${ownerId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      });
      await connection.db.insert(coreSchema.memberships).values({
        organizationId: orgId,
        userId: ownerId,
        role: "owner",
      });
      await setWorkspaceAppEnabled(connection.db, orgId, "automations", true);

      const ownerPrincipal: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId },
        permissions: [
          "automations:read",
          "configuration:publish",
          "approval:read",
          "approval:manage",
        ],
      };

      // 1. Catalog and search exclude workspace.approval.* and workspace.approval.policy.publish
      const cat = (await runtime.execute(
        "automations.catalog",
        {},
        ownerPrincipal,
      )) as { actions: Array<{ name: string }> };
      assert.ok(
        cat.actions.some((a) => a.name === "demo.note.create"),
        "expected automation-callable demo action in catalog",
      );
      for (const forbidden of [
        "workspace.approval.list",
        "workspace.approval.get",
        "workspace.approval.count",
        "workspace.approval.approve",
        "workspace.approval.reject",
        "workspace.approval.edit",
        "workspace.approval.batchApprove",
        "workspace.approval.batchReject",
        "workspace.approval.policy.get",
        "workspace.approval.policy.publish",
      ]) {
        assert.equal(
          cat.actions.some((a) => a.name === forbidden),
          false,
          `expected ${forbidden} to be excluded from automations.catalog`,
        );
      }
      const search = (await runtime.execute(
        "automations.action.search",
        { query: "approval", limit: 50 },
        ownerPrincipal,
      )) as { actions: Array<{ name: string }> };
      assert.equal(
        search.actions.some((a) => a.name.startsWith("workspace.approval.")),
        false,
      );

      // 2. Creating an automation targeting workspace.approval.approve or workspace.approval.policy.publish fails
      for (const targetAction of [
        "workspace.approval.approve",
        "workspace.approval.policy.publish",
      ]) {
        await assert.rejects(
          () =>
            runtime.execute(
              "automations.automation.create",
              {
                name: `Blocked ${targetAction}`,
                enabled: true,
                event: happened.type,
                conditions: [],
                action: targetAction,
                input: [],
              },
              ownerPrincipal,
              randomUUID(),
            ),
          (err: unknown) =>
            err instanceof ActionError &&
            err.code === "INVALID_INPUT" &&
            /not available/.test(err.message),
        );
      }

      // 3. Even if a rule exists in configuration_revisions, automations.dispatch.match blocks it
      const ruleId = randomUUID();
      const revisionId = randomUUID();
      await connection.db.insert(coreSchema.configurationRevisions).values({
        organizationId: orgId,
        id: revisionId,
        key: "automations.rules",
        schemaVersion: 1,
        revision: 1,
        content: {
          automations: [
            {
              id: ruleId,
              name: "Legacy approval rule",
              enabled: true,
              event: happened.type,
              conditions: [],
              action: "workspace.approval.approve",
              input: [{ property: "id", value: randomUUID() }],
              responsibleMemberId: ownerId,
            },
            {
              id: randomUUID(),
              name: "Legacy policy publish rule",
              enabled: true,
              event: happened.type,
              conditions: [],
              action: "workspace.approval.policy.publish",
              input: [],
              responsibleMemberId: ownerId,
            },
          ],
        },
        actor: { kind: "user", id: ownerId },
        receiptKey: `test:${revisionId}`,
      });

      const planned = (await runtime.execute(
        "automations.dispatch.match",
        {
          id: randomUUID(),
          type: happened.type,
          payload: {
            status: "ok",
            amount: 1,
            flag: true,
            tags: [],
          },
        },
        {
          organizationId: orgId,
          actor: { kind: "service", id: serviceId },
          permissions: ["automations:run"],
        },
      )) as Array<{ action: string; blocked: string | null }>;
      assert.equal(planned.length, 2);
      for (const item of planned) {
        assert.match(item.blocked ?? "", /not available/);
      }

      // 4. Direct ActionRuntime execution as an automation actor fails closed
      const automationPrincipal: Principal = {
        organizationId: orgId,
        actor: {
          kind: "user",
          id: ownerId,
          automation: { id: ruleId, revisionId },
        },
        permissions: [
          "approval:read",
          "approval:manage",
          "configuration:publish",
        ],
      };
      await assert.rejects(
        () =>
          runtime.execute(
            "workspace.approval.approve",
            { id: randomUUID() },
            automationPrincipal,
            randomUUID(),
          ),
        (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
      );
        await assert.rejects(
          () =>
            runtime.execute(
              "workspace.approval.policy.publish",
              {
                content: {
                  humanConfirmationForAiSends: false,
                  fourEyesApproval: false,
                },
                expectedRevision: null,
              },
              automationPrincipal,
              randomUUID(),
            ),
          (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
        );
      } finally {
        await connection.db
          .delete(coreSchema.configurationRevisions)
          .where(eq(coreSchema.configurationRevisions.organizationId, orgId));
        await connection.db
          .delete(coreSchema.workspaceApps)
          .where(eq(coreSchema.workspaceApps.organizationId, orgId));
        await connection.db
          .delete(coreSchema.memberships)
          .where(eq(coreSchema.memberships.organizationId, orgId));
        await connection.db
          .delete(coreSchema.user)
          .where(eq(coreSchema.user.id, ownerId));
      }
    } finally {
      await connection.close();
    }
  },
);

test(
  "AutomationApprovalPort standing allows missing retryKey only when allowMissingRetryKey is true",
  { skip: !process.env["DATABASE_URL"] },
  async () => {
    const connection = createDb(process.env["DATABASE_URL"]!);
    try {
      await migrateCore(connection.db);
      const plugins = new PluginRegistry();
      const actions = new ActionRegistry(plugins);
      const configurationsRegistry = new ConfigurationRegistry();
      const attributes = new AttributeRegistry(plugins);
      const bus = new InMemoryEventBus();
      const ports = new PortRegistry(plugins);

      const automations = createAutomationsPlugin({
        rolePermissions: {
          owner: ["automations:read", "configuration:publish", "demo:write"],
          editor: ["automations:read"],
          viewer: [],
        },
        events: [happened],
      });
      const demoPlugin: ServerPlugin = {
        manifest: {
          name: "demo",
          version: "1.0.0",
          apiVersion: "*",
          entities: [],
          permissions: ["demo:write"],
          publishes: [happened.type],
          subscribes: [],
          actions: ["demo.note.create"],
        },
        install(ctx: Parameters<typeof automations.install>[0]) {
          ctx.actions.register("demo", {
            name: "demo.note.create",
            description: "Create a note",
            permission: "demo:write",
            mutation: true,
            input: z.strictObject({ title: z.string() }),
            output: z.strictObject({ ok: z.literal(true) }),
            handler: async () => ({ ok: true as const }),
          });
        },
      };

      const runtime = new ActionRuntime(
        connection.db,
        actions,
        bus,
        ports,
      );
      for (const plugin of [workspacePlugin, automations, demoPlugin]) {
        plugins.register(plugin.manifest);
      }
      for (const plugin of [workspacePlugin, automations, demoPlugin]) {
        await plugin.migrate?.(connection.db);
      }
      for (const plugin of [workspacePlugin, automations, demoPlugin]) {
        plugin.install({
          actions,
          configurations: configurationsRegistry,
          attributes,
          bus,
          ports,
          execute: (action, input, principal, idempotencyKey) =>
            runtime.execute(action, input, principal, idempotencyKey),
        });
      }

      const orgId = `auto-standing-${randomUUID()}`;
      const ownerId = `usr-standing-${randomUUID()}`;
      try {
        const now = new Date();
        await connection.db.insert(coreSchema.user).values({
          id: ownerId,
          name: "Standing Owner",
          email: `${ownerId}@example.test`,
          emailVerified: true,
          createdAt: now,
          updatedAt: now,
        });
        await connection.db.insert(coreSchema.memberships).values({
          organizationId: orgId,
          userId: ownerId,
          role: "owner",
        });
        await setWorkspaceAppEnabled(connection.db, orgId, "automations", true);

        const ownerPrincipal: Principal = {
          organizationId: orgId,
          actor: { kind: "user", id: ownerId },
          permissions: ["automations:read", "configuration:publish"],
        };

        const ruleId = randomUUID();
        const pub1 = (await runtime.execute(
          "automations.configuration.publish",
          {
            expectedRevision: null,
            content: {
              automations: [
                {
                  id: ruleId,
                  name: "Standing rule",
                  enabled: true,
                  event: happened.type,
                  conditions: [],
                  action: "demo.note.create",
                  input: [{ property: "title", value: "hello" }],
                },
              ],
            },
          },
          ownerPrincipal,
          randomUUID(),
        )) as { revision: number };

        const standingSvc = ports.get(AutomationApprovalPort);
        assert.ok(standingSvc);

        let initialHash: string | undefined;
        await connection.db.transaction(async (tx) => {
          const omitted = await standingSvc.standing(tx, {
            organizationId: orgId,
            automationId: ruleId,
            retryKey: null,
          });
          assert.equal(omitted.ok, false);

          const explicitFalse = await standingSvc.standing(tx, {
            organizationId: orgId,
            automationId: ruleId,
            retryKey: null,
            allowMissingRetryKey: false,
          });
          assert.equal(explicitFalse.ok, false);

          const simulated = await standingSvc.standing(tx, {
            organizationId: orgId,
            automationId: ruleId,
            retryKey: null,
            allowMissingRetryKey: true,
          });
          assert.equal(simulated.ok, true);
          if (simulated.ok) {
            assert.equal(simulated.responsibleMemberId, ownerId);
            assert.ok(simulated.permissions.includes("demo:write"));
            assert.match(simulated.definitionHash ?? "", /^[a-f0-9]{64}$/);
            initialHash = simulated.definitionHash;
          }
        });

        // Updating the rule changes AutomationApprovalPort.standing definitionHash.
        await runtime.execute(
          "automations.configuration.publish",
          {
            expectedRevision: pub1.revision,
            content: {
              automations: [
                {
                  id: ruleId,
                  name: "Standing rule updated",
                  enabled: true,
                  event: happened.type,
                  conditions: [],
                  action: "demo.note.create",
                  input: [{ property: "title", value: "changed" }],
                },
              ],
            },
          },
          ownerPrincipal,
          randomUUID(),
        );
        await connection.db.transaction(async (tx) => {
          const afterEdit = await standingSvc.standing(tx, {
            organizationId: orgId,
            automationId: ruleId,
            retryKey: null,
            allowMissingRetryKey: true,
          });
          assert.equal(afterEdit.ok, true);
          if (afterEdit.ok) {
            assert.match(afterEdit.definitionHash ?? "", /^[a-f0-9]{64}$/);
            assert.notEqual(afterEdit.definitionHash, initialHash);
          }
        });
      } finally {
        await connection.db
          .delete(coreSchema.configurationRevisions)
          .where(eq(coreSchema.configurationRevisions.organizationId, orgId));
        await connection.db
          .delete(coreSchema.workspaceApps)
          .where(eq(coreSchema.workspaceApps.organizationId, orgId));
        await connection.db
          .delete(coreSchema.memberships)
          .where(eq(coreSchema.memberships.organizationId, orgId));
        await connection.db
          .delete(coreSchema.user)
          .where(eq(coreSchema.user.id, ownerId));
      }
    } finally {
      await connection.close();
    }
  },
);

test(
  "workspace.approval.redraft_requested and internal approval events are excluded from automations.event.list, creation, dispatch, and subscriptions",
  { skip: !process.env["DATABASE_URL"] },
  async () => {
    const connection = createDb(process.env["DATABASE_URL"]!);
    try {
      await migrateCore(connection.db);
      const plugins = new PluginRegistry();
      const actions = new ActionRegistry(plugins);
      const configurationsRegistry = new ConfigurationRegistry();
      const attributes = new AttributeRegistry(plugins);
      const baseBus = new InMemoryEventBus();
      const subscribedTypes: string[] = [];
      const bus: typeof baseBus = {
        publish: baseBus.publish.bind(baseBus),
        subscribe(type, handler) {
          subscribedTypes.push(type);
          return baseBus.subscribe(type, handler);
        },
      } as typeof baseBus;
      const ports = new PortRegistry(plugins);

      const approvalRequested = defineEvent(
        "workspace.approval.requested",
        z.object({ approvalId: z.string(), action: z.string() }),
      );
      const approvalRedraft = defineEvent(
        "workspace.approval.redraft_requested",
        z.object({
          approvalId: z.string(),
          agentId: z.string(),
          runId: z.string().nullable(),
          action: z.string(),
          redraftAttempt: z.number().int(),
        }),
      );
      const approvalEdited = defineEvent(
        "workspace.approval.edited",
        z.object({ approvalId: z.string(), action: z.string() }),
      );
      const approvalResolved = defineEvent(
        "workspace.approval.resolved",
        z.object({ approvalId: z.string(), status: z.string() }),
      );

      const automations = createAutomationsPlugin({
        rolePermissions: {
          owner: ["automations:read", "configuration:publish"],
          editor: ["automations:read"],
          viewer: [],
        },
        events: [
          happened,
          approvalRequested,
          approvalRedraft,
          approvalEdited,
          approvalResolved,
        ],
      });
      const demoPlugin: ServerPlugin = {
        manifest: {
          name: "demo",
          version: "1.0.0",
          apiVersion: "*",
          entities: [],
          permissions: ["demo:write"],
          publishes: [happened.type],
          subscribes: [],
          actions: ["demo.note.create"],
        },
        install(ctx: Parameters<typeof automations.install>[0]) {
          ctx.actions.register("demo", {
            name: "demo.note.create",
            description: "Create a note",
            permission: "demo:write",
            mutation: true,
            input: z.strictObject({ title: z.string() }),
            output: z.strictObject({ ok: z.literal(true) }),
            handler: async () => ({ ok: true as const }),
          });
        },
      };

      const runtime = new ActionRuntime(connection.db, actions, bus, ports);
      for (const plugin of [workspacePlugin, automations, demoPlugin]) {
        plugins.register(plugin.manifest);
      }
      for (const plugin of [workspacePlugin, automations, demoPlugin]) {
        await plugin.migrate?.(connection.db);
      }
      for (const plugin of [workspacePlugin, automations, demoPlugin]) {
        plugin.install({
          actions,
          configurations: configurationsRegistry,
          attributes,
          bus: plugin === automations ? bus : baseBus,
          ports,
          execute: (action, input, principal, idempotencyKey) =>
            runtime.execute(action, input, principal, idempotencyKey),
        });
      }

      assert.equal(
        subscribedTypes.includes("workspace.approval.redraft_requested"),
        false,
      );
      assert.equal(
        subscribedTypes.includes("workspace.approval.requested"),
        false,
      );
      assert.equal(
        subscribedTypes.includes("workspace.approval.edited"),
        false,
      );
      assert.equal(subscribedTypes.includes("demo.thing.happened"), true);

      const orgId = `auto-redraft-excl-${randomUUID()}`;
      const ownerId = `usr-owner-${randomUUID()}`;
      const now = new Date();
      try {
        await connection.db.insert(coreSchema.user).values({
          id: ownerId,
          name: "Owner",
          email: `${ownerId}@example.test`,
          emailVerified: true,
          createdAt: now,
          updatedAt: now,
        });
        await connection.db.insert(coreSchema.memberships).values({
          organizationId: orgId,
          userId: ownerId,
          role: "owner",
        });
        await setWorkspaceAppEnabled(connection.db, orgId, "automations", true);
        const ownerPrincipal: Principal = {
          organizationId: orgId,
          actor: { kind: "user", id: ownerId },
          permissions: ["automations:read", "configuration:publish"],
        };

        const eventList = (await runtime.execute(
          "automations.event.list",
          {},
          ownerPrincipal,
        )) as { events: Array<{ type: string }> };
        assert.equal(
          eventList.events.some(
            (e) => e.type === "workspace.approval.redraft_requested",
          ),
          false,
        );
        assert.equal(
          eventList.events.some((e) => e.type === "workspace.approval.requested"),
          false,
        );
        assert.equal(
          eventList.events.some((e) => e.type === "workspace.approval.edited"),
          false,
        );
        assert.equal(
          eventList.events.some((e) => e.type === "demo.thing.happened"),
          true,
        );
        assert.equal(
          eventList.events.some((e) => e.type === "workspace.approval.resolved"),
          true,
        );

        await assert.rejects(
          () =>
            runtime.execute(
              "automations.automation.create",
              {
                name: "Blocked redraft trigger",
                enabled: true,
                event: "workspace.approval.redraft_requested",
                conditions: [],
                action: "demo.note.create",
                input: [{ property: "title", value: "never" }],
              },
              ownerPrincipal,
              randomUUID(),
            ),
          (err: unknown) =>
            err instanceof ActionError && err.code === "INVALID_INPUT",
        );

        const revisionId = randomUUID();
        await connection.db.insert(coreSchema.configurationRevisions).values({
          organizationId: orgId,
          id: revisionId,
          key: "automations.rules",
          schemaVersion: 1,
          revision: 1,
          content: {
            automations: [
              {
                id: randomUUID(),
                name: "Legacy redraft rule",
                enabled: true,
                event: "workspace.approval.redraft_requested",
                conditions: [],
                action: "demo.note.create",
                input: [{ property: "title", value: "loop" }],
                responsibleMemberId: ownerId,
              },
            ],
          },
          actor: { kind: "user", id: ownerId },
          receiptKey: `test:${revisionId}`,
        });

        const planned = (await runtime.execute(
          "automations.dispatch.match",
          {
            id: randomUUID(),
            type: "workspace.approval.redraft_requested",
            payload: {
              approvalId: randomUUID(),
              agentId: "agent:x",
              runId: null,
              action: "demo.note.create",
              redraftAttempt: 1,
            },
          },
          {
            organizationId: orgId,
            actor: { kind: "service", id: serviceId },
            permissions: ["automations:run"],
          },
        )) as unknown[];
        assert.deepEqual(planned, []);
      } finally {
        await connection.db
          .delete(coreSchema.configurationRevisions)
          .where(eq(coreSchema.configurationRevisions.organizationId, orgId));
        await connection.db
          .delete(coreSchema.workspaceApps)
          .where(eq(coreSchema.workspaceApps.organizationId, orgId));
        await connection.db
          .delete(coreSchema.memberships)
          .where(eq(coreSchema.memberships.organizationId, orgId));
        await connection.db
          .delete(coreSchema.user)
          .where(eq(coreSchema.user.id, ownerId));
      }
    } finally {
      await connection.close();
    }
  },
);

const publishedRules = [
  { id: "a", name: "Route new deals", enabled: true, event: "crm.deal.changed", action: "projects.task.create" },
  { id: "b", name: "Notify support", enabled: false, event: "support.ticket.changed", action: "messaging.message.send" },
  { id: "c", name: "Follow up", enabled: true, event: "support.ticket.created", action: "projects.task.create" },
];

test("published automation filters match name, event and action ignoring case and padding", () => {
  for (const [query, ids] of [
    ["   ", ["a", "b", "c"]],
    ["  New DEALS ", ["a"]],
    ["SUPPORT.TICKET", ["b", "c"]],
    ["projects.task", ["a", "c"]],
    ["no match", []],
  ] as const) {
    const { visible } = filterPublishedAutomations(publishedRules, query, "all");
    assert.deepEqual(visible.map((rule) => rule.id), ids);
  }
});

test("status counts reflect the search and are independent of the active status", () => {
  for (const status of ["all", "enabled", "disabled"] as const) {
    const { visible, counts } = filterPublishedAutomations(publishedRules, "support", status);
    assert.deepEqual(counts, { all: 2, enabled: 1, disabled: 1 });
    assert.equal(visible.length, counts[status]);
    const expected = { all: ["b", "c"], enabled: ["c"], disabled: ["b"] };
    assert.deepEqual(visible.map((rule) => rule.id), expected[status]);
  }
});

test("an empty filter result keeps alternative counts and leaves the published revision intact", () => {
  const rules = Object.freeze(publishedRules.map((rule) => Object.freeze({ ...rule })));
  assert.deepEqual(filterPublishedAutomations(rules, "projects.task", "disabled"), {
    visible: [],
    counts: { all: 2, enabled: 2, disabled: 0 },
  });
  assert.deepEqual(filterPublishedAutomations(rules, "", "all"), {
    visible: publishedRules,
    counts: { all: 3, enabled: 2, disabled: 1 },
  });
  assert.deepEqual(filterPublishedAutomations([], "", "all"), {
    visible: [],
    counts: { all: 0, enabled: 0, disabled: 0 },
  });
});
