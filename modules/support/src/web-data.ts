import { z } from "zod";
import type { ActionClient } from "@owneverything/core/web";
import {
  SupportProject,
  TicketNote,
  TicketRecord,
  WorkspaceCompany,
  WorkspaceMember,
  TicketStatusKey,
  TicketStatusCategory,
  TicketPriority,
} from "@owneverything/contracts";
import { defaultDesk, type Desk } from "./desk-model.ts";

export const supportSections = [
  "tickets",
  "mine",
  "queues",
  "replies",
  "settings",
] as const;
export const TicketInboxView = z.object({
  section: z.enum(supportSections).catch("tickets").default("tickets"),
  query: z.string().max(200).default(""),
  category: TicketStatusCategory.or(z.literal("")).catch("").default(""),
  /** A workflow status key. */
  status: TicketStatusKey.or(z.literal("")).catch("").default(""),
  sla: z
    .enum(["", "breached", "due_soon", "on_track", "paused"])
    .catch("")
    .default(""),
  priority: TicketPriority.or(z.literal("")).default(""),
  assignment: z.enum(["any", "mine", "unassigned"]).default("any"),
  queue: z.string().max(80).default(""),
  companyId: z.uuid().or(z.literal("")).default(""),
});
export type InboxView = z.infer<typeof TicketInboxView>;
export function ticketListFilters(view: InboxView) {
  return {
    query: view.query,
    assignment: view.section === "mine" ? "mine" : view.assignment,
    ...(view.category ? { statusCategory: view.category } : {}),
    ...(view.status ? { status: view.status } : {}),
    ...(view.sla ? { sla: view.sla } : {}),
    ...(view.priority ? { priority: view.priority } : {}),
    ...(view.queue.trim() ? { queue: view.queue.trim() } : {}),
    ...(view.companyId ? { companyId: view.companyId } : {}),
  };
}

export type Ticket = z.infer<typeof TicketRecord>;
export type Note = z.infer<typeof TicketNote>;
export type Options = {
  companies: z.infer<typeof WorkspaceCompany>[];
  projects: z.infer<typeof SupportProject>[];
  members: z.infer<typeof WorkspaceMember>[];
};
export const priorities = {
  low: "Low",
  normal: "Normal",
  high: "High",
  urgent: "Urgent",
} as const;
export const errorText = (e: unknown) =>
  e instanceof Error ? e.message : "Unable to complete the action";
export const stamp = (value: string) =>
  value.slice(0, 16).replace("T", " ") + " UTC";
export const initialOptions: Options = {
  companies: [],
  projects: [],
  members: [],
};
export const demoOptions: Options = {
  companies: [
    { id: "10000000-0000-4000-8000-000000000001", name: "Forma" },
    { id: "10000000-0000-4000-8000-000000000002", name: "Northstar" },
  ],
  projects: [
    {
      id: "20000000-0000-4000-8000-000000000001",
      name: "Forma · Onboarding",
      companyId: "10000000-0000-4000-8000-000000000001",
    },
  ],
  members: [
    { id: "demo-alex", name: "Alex Morgan" },
    { id: "demo-sam", name: "Sam Chen" },
  ],
};
const always = { start: "00:00", end: "24:00" };
/** Fictional demo desk: every day open so demo SLA times read plainly. */
export const demoDesk: Desk = {
  ...defaultDesk,
  calendar: {
    timeZone: "UTC",
    hours: {
      monday: always,
      tuesday: always,
      wednesday: always,
      thursday: always,
      friday: always,
      saturday: always,
      sunday: always,
    },
  },
  slaPolicies: [
    {
      queue: null,
      priority: null,
      firstResponseMinutes: 240,
      resolutionMinutes: 2880,
    },
  ],
};
const demoNow = Date.now();
const ago = (minutes: number) =>
  new Date(demoNow - minutes * 60_000).toISOString();
export const demoTickets: Ticket[] = (
  [
    [
      "Workspace access for the new team",
      "A few teammates are joining on Monday. Can we confirm the access they need?",
      "open",
      "open",
      "normal",
      "General",
      200,
    ],
    [
      "Import stops at the last step",
      "The company import reaches the final step, but the records do not appear. We have a sample file ready to share.",
      "in_progress",
      "open",
      "high",
      "Product",
      300,
    ],
    [
      "Confirm the onboarding checklist",
      "We have completed setup and would like to confirm the next steps before our kickoff.",
      "waiting",
      "pending",
      "normal",
      "Onboarding",
      90,
    ],
    [
      "Update the billing contact",
      "The new billing contact is now in place. Thanks for the quick turnaround.",
      "resolved",
      "resolved",
      "low",
      "General",
      1500,
    ],
  ] as const
).map(
  ([subject, description, status, category, priority, queue, age], index) => {
    const createdAt = ago(age);
    const policy = {
      firstResponseMinutes: 240,
      resolutionMinutes: 2880,
      calendar: demoDesk.calendar,
      configuration: null,
    };
    const due = (minutes: number) =>
      new Date(new Date(createdAt).getTime() + minutes * 60_000).toISOString();
    return TicketRecord.parse({
      id: `00000000-0000-4000-8000-00000000000${index}`,
      subject,
      description,
      status,
      statusCategory: category,
      priority,
      queue,
      companyId: demoOptions.companies[index === 3 ? 1 : 0]!.id,
      projectId: index < 3 ? demoOptions.projects[0]!.id : null,
      assigneeId: index === 0 ? null : demoOptions.members[index % 2]!.id,
      version: 1,
      createdAt,
      updatedAt: createdAt,
      createdBy: { kind: "service", id: "demo" },
      policy: {
        template: {
          key: "support.standard",
          version: "1",
          description,
          priority,
        },
        route: { queue },
        assignment: { assigneeId: null },
      },
      sla: {
        policy,
        firstResponseDueAt: due(240),
        resolutionDueAt: due(2880),
        firstRespondedAt: index === 0 ? null : due(30),
        resolvedAt: category === "resolved" ? ago(60) : null,
        pausedAt: category === "pending" ? ago(30) : null,
        pausedMinutes: 0,
        firstResponseBreachedAt: index === 1 ? due(240) : null,
        resolutionBreachedAt: null,
      },
      mergedIntoId: null,
    });
  },
);
export async function allOptions<T extends { id: string }>(
  actions: ActionClient,
  action: string,
  schema: z.ZodType<T>,
) {
  const rows: T[] = [];
  let after: string | undefined;
  do {
    const page = z.array(schema).parse(
      await actions.execute(action, {
        limit: 100,
        ...(after ? { after } : {}),
      }),
    );
    rows.push(...page);
    after = page.length === 100 ? page.at(-1)?.id : undefined;
  } while (after);
  return rows;
}

/** Related directories are optional; ticket access does not imply directory access. */
export async function loadLinkOptions(actions: ActionClient): Promise<Options> {
  const [companies, projects, members] = await Promise.all([
    actions.permissions.includes("customer:read")
      ? allOptions(actions, "workspace.company.list", WorkspaceCompany)
      : [],
    allOptions(actions, "support.project.list", SupportProject),
    actions.permissions.includes("member:read")
      ? allOptions(actions, "workspace.member.list", WorkspaceMember)
      : [],
  ]);
  return { companies, projects, members };
}
// Retain a retry key for an unchanged request after a lost response.
export function retryKey(
  ref: { current: { fingerprint: string; key: string } | null },
  input: unknown,
) {
  const fingerprint = JSON.stringify(input);
  if (ref.current?.fingerprint !== fingerprint)
    ref.current = { fingerprint, key: crypto.randomUUID() };
  return ref.current.key;
}
/** The full update input for one ticket with some fields changed. */
export function ticketEdit(ticket: Ticket, changes: Partial<Ticket> = {}) {
  const next = { ...ticket, ...changes };
  return {
    id: ticket.id,
    expectedVersion: ticket.version,
    subject: next.subject,
    description: next.description,
    companyId: next.companyId,
    projectId: next.projectId,
    status: next.status,
    priority: next.priority,
    queue: next.queue,
    assigneeId: next.assigneeId,
  };
}
