import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import {
  ActionRegistry,
  AttributeRegistry,
  ConfigurationRegistry,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
  type ActionContext,
  type Principal,
} from "@owneverything/core";
import {
  BUNDLED_INTEGRATION_PACKS,
  ExternalToolPort,
  defineEvent,
  type ExternalDynamicEventSchema,
  type ExternalToolDescriptor,
  type ExternalToolService,
  type IntegrationStarterRecipe,
} from "@owneverything/contracts";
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

test("filterPublishedAutomations filters by status and search text across name, event, and action", () => {
  const rules = [
    {
      id: "1",
      name: "Route new deals",
      enabled: true,
      event: "crm.deal.changed",
      action: "projects.task.create",
    },
    {
      id: "2",
      name: "Notify on urgent ticket",
      enabled: false,
      event: "support.ticket.changed",
      action: "messaging.message.send",
    },
  ];
  assert.equal(filterPublishedAutomations(rules, "", "all").length, 2);
  assert.deepEqual(
    filterPublishedAutomations(rules, "", "enabled").map((r) => r.id),
    ["1"],
  );
  assert.deepEqual(
    filterPublishedAutomations(rules, "", "disabled").map((r) => r.id),
    ["2"],
  );
  assert.deepEqual(
    filterPublishedAutomations(rules, "support.ticket", "all").map((r) => r.id),
    ["2"],
  );
  assert.deepEqual(
    filterPublishedAutomations(rules, "projects.task", "enabled").map((r) => r.id),
    ["1"],
  );
  assert.deepEqual(
    filterPublishedAutomations(rules, "projects.task", "disabled").map((r) => r.id),
    [],
  );
});
