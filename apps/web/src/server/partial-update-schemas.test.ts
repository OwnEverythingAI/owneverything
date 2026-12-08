import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import {
  AlertSourceInput,
  CannedReplyFields,
  CompanyFields,
  ConnectGitHubRepository,
  ContactFields,
  CreateDocument,
  CreateEvent,
  CreateProject,
  CreateTask,
  CrmAttributeUpdate,
  CrmCustomRecordUpdate,
  CrmListEntryUpdate,
  CrmListUpdate,
  CrmListViewUpdate,
  CrmObjectUpdate,
  DealFields,
  DealPatchFields,
  DealViewFields,
  LabelFields,
  RegisterAgentIdentity,
  TicketRequest,
  UpdateAgentIdentity,
  UpdateAlertSource,
  UpdateCalendar,
  UpdateCannedReply,
  UpdateCompany,
  UpdateContact,
  UpdateCycle,
  UpdateDeal,
  UpdateDealView,
  UpdateDocument,
  UpdateEvent,
  UpdateGitHubRepository,
  UpdateLabel,
  UpdateMilestone,
  UpdateOccurrence,
  UpdateProject,
  UpdateTask,
  UpdateTaskComment,
  UpdateTaskView,
  UpdateTicket,
} from "@owneverything/contracts";
import { composePlatform } from "@owneverything/testing";
import { defaultPlugins } from "./platform.ts";

const id = randomUUID();

test("all exported Update* schemas parse minimal identity/version without injecting defaults", () => {
  const cases: Array<{
    name: string;
    parse: (input: unknown) => Record<string, unknown>;
    minimal: Record<string, unknown>;
    expectedKeys: string[];
  }> = [
    {
      name: "UpdateAgentIdentity",
      parse: (i) => UpdateAgentIdentity.parse(i),
      minimal: { agentId: "agent:helper", expectedVersion: 1 },
      expectedKeys: ["agentId", "expectedVersion"],
    },
    {
      name: "UpdateProject",
      parse: (i) => UpdateProject.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "UpdateTask",
      parse: (i) => UpdateTask.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "UpdateLabel",
      parse: (i) => UpdateLabel.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "UpdateCycle",
      parse: (i) => UpdateCycle.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "UpdateMilestone",
      parse: (i) => UpdateMilestone.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "UpdateTaskComment",
      parse: (i) => UpdateTaskComment.parse(i),
      minimal: { id, expectedVersion: 1, body: "Updated comment" },
      expectedKeys: ["body", "expectedVersion", "id"],
    },
    {
      name: "UpdateTaskView",
      parse: (i) => UpdateTaskView.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "UpdateTicket",
      parse: (i) => UpdateTicket.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "UpdateCannedReply",
      parse: (i) => UpdateCannedReply.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "UpdateCompany",
      parse: (i) => UpdateCompany.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "UpdateContact",
      parse: (i) => UpdateContact.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "UpdateDeal",
      parse: (i) => UpdateDeal.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "UpdateDealView",
      parse: (i) => UpdateDealView.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "CrmObjectUpdate",
      parse: (i) => CrmObjectUpdate.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "CrmAttributeUpdate",
      parse: (i) => CrmAttributeUpdate.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "CrmCustomRecordUpdate",
      parse: (i) => CrmCustomRecordUpdate.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "CrmListUpdate",
      parse: (i) => CrmListUpdate.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "CrmListEntryUpdate",
      parse: (i) => CrmListEntryUpdate.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "CrmListViewUpdate",
      parse: (i) => CrmListViewUpdate.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "UpdateDocument",
      parse: (i) => UpdateDocument.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "UpdateGitHubRepository",
      parse: (i) => UpdateGitHubRepository.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "UpdateAlertSource",
      parse: (i) => UpdateAlertSource.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "UpdateCalendar",
      parse: (i) => UpdateCalendar.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "UpdateEvent",
      parse: (i) => UpdateEvent.parse(i),
      minimal: { id, expectedVersion: 1 },
      expectedKeys: ["expectedVersion", "id"],
    },
    {
      name: "UpdateOccurrence",
      parse: (i) => UpdateOccurrence.parse(i),
      minimal: { eventId: id, date: "2026-11-04", expectedVersion: 1 },
      expectedKeys: ["date", "eventId", "expectedVersion"],
    },
    {
      name: "DealPatchFields",
      parse: (i) => DealPatchFields.parse(i),
      minimal: {},
      expectedKeys: [],
    },
  ];

  for (const c of cases) {
    const parsed = c.parse(c.minimal);
    assert.deepEqual(
      Object.keys(parsed).sort(),
      c.expectedKeys,
      `${c.name} injected unexpected default keys`,
    );
  }
});

test("inline inbox update schemas accept minimal identity/version without injecting defaults", async () => {
  const platform = composePlatform(defaultPlugins);
  try {
    for (const actionName of ["inbox.mailbox.update", "inbox.thread.update"]) {
      const action = platform.actions.get(actionName);
      const parsed = action.input.parse({ id, expectedVersion: 1 }) as Record<
        string,
        unknown
      >;
      assert.deepEqual(Object.keys(parsed).sort(), ["expectedVersion", "id"]);
    }
  } finally {
    await platform.close();
  }
});

test("Update* schemas allow null only on nullable fields and reject invalid explicit values", () => {
  // Nullable fields accept null
  assert.deepEqual(
    UpdateProject.parse({ id, expectedVersion: 1, companyId: null, ownerId: null }),
    { id, expectedVersion: 1, companyId: null, ownerId: null },
  );
  assert.deepEqual(
    UpdateTask.parse({
      id,
      expectedVersion: 1,
      assigneeId: null,
      dueDate: null,
      estimate: null,
      parentId: null,
      cycleId: null,
      milestoneId: null,
      triageState: null,
    }),
    {
      id,
      expectedVersion: 1,
      assigneeId: null,
      dueDate: null,
      estimate: null,
      parentId: null,
      cycleId: null,
      milestoneId: null,
      triageState: null,
    },
  );
  assert.deepEqual(
    UpdateMilestone.parse({ id, expectedVersion: 1, targetDate: null }),
    { id, expectedVersion: 1, targetDate: null },
  );
  assert.deepEqual(
    UpdateTicket.parse({
      id,
      expectedVersion: 1,
      companyId: null,
      projectId: null,
      assigneeId: null,
    }),
    {
      id,
      expectedVersion: 1,
      companyId: null,
      projectId: null,
      assigneeId: null,
    },
  );
  assert.deepEqual(
    UpdateCompany.parse({
      id,
      expectedVersion: 1,
      domain: null,
      industry: null,
      sizeBand: null,
      address: null,
      description: null,
      faviconUrl: null,
      enrichedAt: null,
    }),
    {
      id,
      expectedVersion: 1,
      domain: null,
      industry: null,
      sizeBand: null,
      address: null,
      description: null,
      faviconUrl: null,
      enrichedAt: null,
    },
  );
  assert.deepEqual(
    UpdateContact.parse({
      id,
      expectedVersion: 1,
      email: null,
      companyId: null,
      title: null,
      enrichedAt: null,
    }),
    {
      id,
      expectedVersion: 1,
      email: null,
      companyId: null,
      title: null,
      enrichedAt: null,
    },
  );
  assert.deepEqual(
    UpdateDeal.parse({
      id,
      expectedVersion: 1,
      contactId: null,
      ownerId: null,
      expectedCloseDate: null,
      probability: null,
      source: null,
      lostReason: null,
    }),
    {
      id,
      expectedVersion: 1,
      contactId: null,
      ownerId: null,
      expectedCloseDate: null,
      probability: null,
      source: null,
      lostReason: null,
    },
  );
  assert.deepEqual(
    UpdateDocument.parse({
      id,
      expectedVersion: 1,
      companyId: null,
      projectId: null,
      ticketId: null,
      parentId: null,
      icon: null,
      cover: null,
    }),
    {
      id,
      expectedVersion: 1,
      companyId: null,
      projectId: null,
      ticketId: null,
      parentId: null,
      icon: null,
      cover: null,
    },
  );
  assert.deepEqual(
    UpdateGitHubRepository.parse({ id, expectedVersion: 1, hookId: null }),
    { id, expectedVersion: 1, hookId: null },
  );
  assert.deepEqual(
    UpdateEvent.parse({ id, expectedVersion: 1, reminderMinutes: null }),
    { id, expectedVersion: 1, reminderMinutes: null },
  );
  assert.deepEqual(
    UpdateOccurrence.parse({
      eventId: id,
      date: "2026-11-04",
      expectedVersion: 1,
      title: null,
      location: null,
      start: null,
      end: null,
    }),
    {
      eventId: id,
      date: "2026-11-04",
      expectedVersion: 1,
      title: null,
      location: null,
      start: null,
      end: null,
    },
  );

  // Non-nullable fields reject null
  const nonNullableRejects: Array<[() => unknown, string]> = [
    [() => UpdateAgentIdentity.parse({ agentId: "agent:a", expectedVersion: 1, name: null }), "agent name null"],
    [() => UpdateAgentIdentity.parse({ agentId: "agent:a", expectedVersion: 1, description: null }), "agent description null"],
    [() => UpdateProject.parse({ id, expectedVersion: 1, name: null }), "project name null"],
    [() => UpdateProject.parse({ id, expectedVersion: 1, status: null }), "project status null"],
    [() => UpdateTask.parse({ id, expectedVersion: 1, title: null }), "task title null"],
    [() => UpdateTask.parse({ id, expectedVersion: 1, description: null }), "task description null"],
    [() => UpdateLabel.parse({ id, expectedVersion: 1, name: null }), "label name null"],
    [() => UpdateLabel.parse({ id, expectedVersion: 1, archived: null }), "label archived null"],
    [() => UpdateCycle.parse({ id, expectedVersion: 1, name: null }), "cycle name null"],
    [() => UpdateCycle.parse({ id, expectedVersion: 1, status: null }), "cycle status null"],
    [() => UpdateMilestone.parse({ id, expectedVersion: 1, name: null }), "milestone name null"],
    [() => UpdateMilestone.parse({ id, expectedVersion: 1, status: null }), "milestone status null"],
    [() => UpdateTaskComment.parse({ id, expectedVersion: 1, body: null }), "comment body null"],
    [() => UpdateTaskView.parse({ id, expectedVersion: 1, name: null }), "taskView name null"],
    [() => UpdateTicket.parse({ id, expectedVersion: 1, subject: null }), "ticket subject null"],
    [() => UpdateTicket.parse({ id, expectedVersion: 1, queue: null }), "ticket queue null"],
    [() => UpdateCannedReply.parse({ id, expectedVersion: 1, title: null }), "cannedReply title null"],
    [() => UpdateCannedReply.parse({ id, expectedVersion: 1, archived: null }), "cannedReply archived null"],
    [() => UpdateCompany.parse({ id, expectedVersion: 1, name: null }), "company name null"],
    [() => UpdateContact.parse({ id, expectedVersion: 1, displayName: null }), "contact displayName null"],
    [() => UpdateDeal.parse({ id, expectedVersion: 1, valueMinor: null }), "deal valueMinor null"],
    [() => UpdateDealView.parse({ id, expectedVersion: 1, layout: null }), "dealView layout null"],
    [() => UpdateDocument.parse({ id, expectedVersion: 1, title: null }), "document title null"],
    [() => UpdateDocument.parse({ id, expectedVersion: 1, folder: null }), "document folder null"],
    [() => UpdateDocument.parse({ id, expectedVersion: 1, position: null }), "document position null"],
    [() => UpdateDocument.parse({ id, expectedVersion: 1, revisionMode: null }), "document revisionMode null"],
    [() => UpdateGitHubRepository.parse({ id, expectedVersion: 1, enabled: null }), "github enabled null"],
    [() => UpdateAlertSource.parse({ id, expectedVersion: 1, autoTicket: null }), "ops autoTicket null"],
    [() => UpdateCalendar.parse({ id, expectedVersion: 1, name: null }), "calendar name null"],
    [() => UpdateEvent.parse({ id, expectedVersion: 1, title: null }), "event title null"],
    [() => UpdateOccurrence.parse({ eventId: id, date: "2026-11-04", expectedVersion: 1, cancelled: null }), "occurrence cancelled null"],
  ];
  for (const [fn, label] of nonNullableRejects)
    assert.throws(fn, `${label} should fail validation`);

  // Invalid explicit values fail validation
  const invalidValues: Array<[() => unknown, string]> = [
    [() => UpdateAgentIdentity.parse({ agentId: "agent:a", expectedVersion: 1, name: "   " }), "empty agent name"],
    [() => UpdateProject.parse({ id, expectedVersion: 1, name: "" }), "empty project name"],
    [() => UpdateProject.parse({ id, expectedVersion: 1, key: "bad" }), "invalid project key"],
    [() => UpdateTask.parse({ id, expectedVersion: 1, title: "" }), "empty task title"],
    [() => UpdateTask.parse({ id, expectedVersion: 1, priority: "invalid" }), "invalid task priority"],
    [() => UpdateLabel.parse({ id, expectedVersion: 1, name: "" }), "empty label name"],
    [() => UpdateLabel.parse({ id, expectedVersion: 1, color: "black" }), "invalid label color"],
    [() => UpdateCycle.parse({ id, expectedVersion: 1, name: "" }), "empty cycle name"],
    [() => UpdateCycle.parse({ id, expectedVersion: 1, startDate: "2026-05-10", endDate: "2026-05-01" }), "reversed cycle dates"],
    [() => UpdateMilestone.parse({ id, expectedVersion: 1, name: "" }), "empty milestone name"],
    [() => UpdateTaskComment.parse({ id, expectedVersion: 1, body: "   " }), "empty comment body"],
    [() => UpdateTaskView.parse({ id, expectedVersion: 1, name: "" }), "empty taskView name"],
    [() => UpdateTicket.parse({ id, expectedVersion: 1, subject: "" }), "empty ticket subject"],
    [() => UpdateTicket.parse({ id, expectedVersion: 1, queue: "" }), "empty ticket queue"],
    [() => UpdateCannedReply.parse({ id, expectedVersion: 1, title: "" }), "empty cannedReply title"],
    [() => UpdateCannedReply.parse({ id, expectedVersion: 1, body: "" }), "empty cannedReply body"],
    [() => UpdateCompany.parse({ id, expectedVersion: 1, name: "" }), "empty company name"],
    [() => UpdateContact.parse({ id, expectedVersion: 1, displayName: "" }), "empty contact displayName"],
    [() => UpdateContact.parse({ id, expectedVersion: 1, email: "not-an-email" }), "invalid contact email"],
    [() => UpdateDeal.parse({ id, expectedVersion: 1, currency: "usd" }), "invalid currency"],
    [() => UpdateDealView.parse({ id, expectedVersion: 1, layout: "grid" }), "invalid layout"],
    [() => UpdateDocument.parse({ id, expectedVersion: 1, title: "" }), "empty document title"],
    [() => UpdateDocument.parse({ id, expectedVersion: 1, position: "A0" }), "uppercase document position"],
    [() => UpdateDocument.parse({ id, expectedVersion: 1, position: "a-0" }), "invalid character in document position"],
    [() => UpdateDocument.parse({ id, expectedVersion: 1, icon: "   " }), "empty document icon"],
    [() => UpdateDocument.parse({ id, expectedVersion: 1, revisionMode: "manual" }), "invalid revisionMode"],
    [() => UpdateGitHubRepository.parse({ id, expectedVersion: 1, hookId: "abc" }), "invalid hookId"],
    [() => UpdateAlertSource.parse({ id, expectedVersion: 1, ticketSeverity: "fatal" }), "invalid severity"],
    [() => UpdateCalendar.parse({ id, expectedVersion: 1, color: "neon" }), "invalid calendar color"],
    [() => UpdateEvent.parse({ id, expectedVersion: 1, title: "" }), "empty event title"],
    [() => UpdateOccurrence.parse({ eventId: id, date: "2026-11-04", expectedVersion: 1, title: "" }), "empty occurrence title"],
  ];
  for (const [fn, label] of invalidValues)
    assert.throws(fn, `${label} should fail validation`);
});

test("Create* and *Fields schemas preserve existing default behavior", () => {
  assert.equal(
    RegisterAgentIdentity.parse({
      agentId: "agent:a",
      name: "Agent A",
      responsibleUserId: "u1",
    }).description,
    "",
  );
  assert.equal(CreateProject.parse({ name: "Proj" }).status, "active");
  assert.equal(CreateTask.parse({ projectId: id, title: "Task" }).description, "");
  assert.equal(LabelFields.parse({ name: "Bug" }).color, "gray");
  assert.equal(TicketRequest.parse({ subject: "Help" }).companyId, null);
  assert.deepEqual(CompanyFields.parse({ name: "Acme" }).attributes, {});
  assert.equal(ContactFields.parse({ displayName: "Jane" }).email, null);
  assert.equal(
    DealFields.parse({
      name: "Deal",
      companyId: id,
      valueMinor: 100,
      currency: "USD",
    }).stage,
    "discovery",
  );
  assert.equal(
    DealViewFields.parse({ name: "View", filters: {} }).layout,
    "list",
  );
  assert.equal(
    CreateDocument.parse({ spaceId: id, title: "Doc" }).folder,
    "",
  );
  assert.equal(
    ConnectGitHubRepository.parse({ owner: "org", name: "repo" }).autoLink,
    true,
  );
  assert.equal(
    AlertSourceInput.parse({ key: "prod", name: "Prod" }).ticketSeverity,
    "critical",
  );
  assert.equal(
    CreateEvent.parse({
      calendarId: id,
      title: "Event",
      timeZone: "UTC",
      start: { date: "2026-11-02", time: "09:00" },
      end: { date: "2026-11-02", time: "10:00" },
    }).allDay,
    false,
  );
  assert.equal(
    CannedReplyFields.parse({ title: "Hi", body: "Hello" }).title,
    "Hi",
  );
});
