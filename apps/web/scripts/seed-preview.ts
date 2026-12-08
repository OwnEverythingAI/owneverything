import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  CompanyRecord,
  ContactRecord,
  LabelRecord,
  ProjectRecord,
  TaskRecord,
  DocumentCommentResult,
  DocumentRecord,
  DocumentSpace,
  MessageRecord,
  ChannelRecord,
  TicketRecord,
  EnsuredCalendars,
  EventResult,
  NotificationPage,
} from "@owneverything/contracts";
import { createAuth } from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import { createPlatform } from "../src/server/platform.ts";
import { rolePermissions } from "../src/server/workspace.ts";
import { previewConfig } from "./preview-config.ts";

const config = previewConfig(process.env);
const platform = createPlatform(config.databaseUrl);
const base = new Date();
base.setHours(12, 0, 0, 0);
function date(offset: number) {
  const value = new Date(base);
  value.setDate(value.getDate() + offset);
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
}
try {
  const existing = await platform.db.execute(
    sql`select tablename from pg_catalog.pg_tables where schemaname not in ('pg_catalog', 'information_schema') and schemaname not like 'pg_toast%'`,
  );
  if (existing.length)
    throw new Error(
      "Preview seeding requires an empty database. Existing tables were found; no migrations or records were changed.",
    );
  await platform.migrate();
  const auth = createAuth(
    platform.db,
    {
      mode: "local",
      baseURL: config.baseURL,
      secret: config.secret,
      organizationId: config.organizationId,
    },
    { provisioning: true },
  );
  const people: Array<{
    id: string;
    role: "owner" | "editor" | "viewer";
    email: string;
    name: string;
  }> = [];
  for (const [index, name] of [
    "Alex Morgan",
    "Maya Chen",
    "Jordan Rivera",
    "Riley Patel",
    "Sam Brooks",
    "Taylor Reed",
  ].entries()) {
    const role = index === 0 ? "owner" : index === 5 ? "viewer" : "editor";
    const email =
      index === 0
        ? "owner@preview.example.test"
        : `member${index}@preview.example.test`;
    const person = (
      await auth.api.signUpEmail({
        body: { email, name, password: config.password },
      })
    ).user;
    await setMembership(platform.db, config.organizationId, person.id, role);
    people.push({ id: person.id, role, email, name });
  }
  let sequence = 0;
  async function execute(name: string, input: unknown, person = people[0]!) {
    return platform.runtime.execute(
      name,
      input,
      {
        organizationId: config.organizationId,
        actor: { kind: "user", id: person.id },
        permissions:
          rolePermissions[person.role as keyof typeof rolePermissions],
      },
      `populated-preview:${++sequence}`,
    );
  }
  for (const appId of [
    "crm",
    "support",
    "messaging",
    "calendar",
    "ops",
    "automations",
    "reports",
  ] as const) {
    await execute("workspace.app.enable", { appId });
  }
  const prefixes = [
    "Alder",
    "Briar",
    "Cedar",
    "Harbor",
    "Juniper",
    "Linden",
    "Meridian",
    "Northstar",
  ];
  const suffixes = [
    "Studio",
    "Works",
    "Collective",
    "Labs",
    "Partners",
    "Design",
    "Systems",
    "Group",
  ];
  const companies: z.infer<typeof CompanyRecord>[] = [];
  const contacts: z.infer<typeof ContactRecord>[] = [];
  for (let n = 0; n < 64; n++) {
    const company = CompanyRecord.parse(
      await execute("crm.company.create", {
        name: `${prefixes[Math.floor(n / 8)]} ${suffixes[n % 8]}`,
        domain: `${prefixes[Math.floor(n / 8)]!.toLowerCase()}-${suffixes[n % 8]!.toLowerCase()}.example`,
        industry: ["Design", "Software", "Hospitality", "Logistics"][n % 4],
        sizeBand: (["1-10", "11-50", "51-200", "201-1000"] as const)[n % 4],
        address: { city: ["Example City", "Sample Town", "Fixture Bay"][n % 3] },
      }),
    );
    companies.push(company);
    for (let i = 0; i < 2; i++)
      contacts.push(
        ContactRecord.parse(
          await execute("crm.contact.create", {
            displayName: `${["Avery", "Casey", "Emery", "Jamie", "Morgan", "Quinn", "Robin", "Skyler"][(n + i) % 8]} ${["Lane", "Park", "Stone", "Wells", "Gray", "Ellis", "Blake", "Sage"][Math.floor(n / 8)]}`,
            email: `contact${n * 2 + i}@preview.example.test`,
            companyId: company.id,
            title: ["Operations lead", "Founder", "Finance manager", "Head of delivery"][(n + i) % 4],
            phones: [{ number: `+1 555 01${String((n * 2 + i) % 100).padStart(2, "0")}`, label: "work" }],
          }),
        ),
      );
  }
  const sellers = people.filter((person) => person.role !== "viewer");
  const closeDate = (n: number) =>
    new Date(Date.now() + ((n % 9) - 2) * 21 * 86_400_000).toISOString().slice(0, 10);
  const deals: { id: string; name: string }[] = [];
  for (let n = 0; n < 80; n++) {
    const stage = ["discovery", "qualified", "proposal", "negotiation", "lost"][n % 5]!;
    const deal = (await execute("crm.deal.create", {
      name: `${companies[n % 64]!.name} · ${["Annual renewal", "Team expansion", "Delivery engagement", "Operations package"][n % 4]}`,
      companyId: companies[n % 64]!.id,
      contactId: contacts[(n % 64) * 2]!.id,
      valueMinor: 250000 + (n % 19) * 175000,
      // A few euro deals show that board totals never mix currencies.
      currency: n % 11 === 0 ? "EUR" : "USD",
      stage,
      ownerId: n % 7 === 0 ? null : sellers[n % sellers.length]!.id,
      expectedCloseDate: n % 6 === 0 ? null : closeDate(n),
      source: ["Referral", "Website", "Event", "Outbound"][n % 4],
      ...(stage === "lost" ? { lostReason: ["Budget moved", "Chose another vendor", "Timing"][n % 3] } : {}),
      contactRoles: [
        { contactId: contacts[(n % 64) * 2]!.id, role: "champion" },
        { contactId: contacts[(n % 64) * 2 + 1]!.id, role: "decision_maker" },
      ],
    })) as { id: string; name: string };
    deals.push(deal);
  }
  for (let n = 0; n < 40; n++) {
    const deal = deals[n]!;
    const seller = sellers[n % sellers.length]!;
    const subject = { type: "deal", id: deal.id };
    await execute(
      "crm.activity.create",
      { subject, content: { kind: "note", body: `Discovery notes for **${deal.name}**: priorities and next steps.` } },
      seller,
    );
    if (n % 2 === 0)
      await execute(
        "crm.activity.create",
        {
          subject,
          content: {
            kind: n % 4 === 0 ? "call" : "meeting",
            body: "Reviewed scope and timeline.",
            occurredAt: new Date(Date.now() - (n + 1) * 86_400_000).toISOString(),
            durationMinutes: 30,
            participantIds: [contacts[(n % 64) * 2]!.id],
            outcome: "Agreed to a follow-up",
          },
        },
        seller,
      );
    if (n % 3 === 0)
      await execute(
        "crm.activity.create",
        {
          subject,
          content: {
            kind: "reminder",
            body: "Send the revised proposal",
            dueDate: closeDate(n + 2),
            assigneeId: seller.id,
          },
        },
        seller,
      );
  }
  console.log(
    "Created 64 fictional companies, 128 contacts, 80 deals and their CRM activity.",
  );
  const taskNames = [
    "Confirm project outcomes",
    "Review stakeholder map",
    "Collect source materials",
    "Prepare import mapping",
    "Validate access permissions",
    "Review delivery checklist",
    "Resolve open decisions",
    "Run acceptance review",
    "Publish launch notes",
    "Confirm support handoff",
    "Measure first-week adoption",
    "Close remaining follow-ups",
  ];
  const labels: z.infer<typeof LabelRecord>[] = [];
  for (const [name, color] of [
    ["Bug", "red"],
    ["Customer request", "blue"],
    ["Data", "teal"],
    ["Design", "purple"],
    ["Follow-up", "yellow"],
  ] as const)
    labels.push(
      LabelRecord.parse(await execute("projects.label.create", { name, color })),
    );
  const priorityCycle = ["none", "low", "medium", "high", "urgent", "medium", "low"] as const;
  const projects: z.infer<typeof ProjectRecord>[] = [];
  for (let n = 0; n < 60; n++) {
    const status =
      n % 10 === 9
        ? "archived"
        : n % 10 >= 7
          ? "completed"
          : n % 10 === 0
            ? "planned"
            : "active";
    projects.push(
      ProjectRecord.parse(
        await execute("projects.project.create", {
          name: `${companies[n]!.name} · ${["Workspace launch", "Customer onboarding", "Operations refresh", "Data migration", "Service rollout", "Support transition"][n % 6]}`,
          description:
            "Fictional populated preview. Coordinate delivery, decisions and ownership across the team.",
          companyId: companies[n]!.id,
          ownerId: n % 9 === 0 ? null : people[n % 5]!.id,
          status,
          tasks: taskNames.map((title, i) => ({
            title,
            description: `Fictional preview task for ${companies[n]!.name}. Capture the decision, owner and next step before closing this item.`,
            status:
              status === "completed" || status === "archived"
                ? "done"
                : status === "planned"
                  ? "todo"
                  : [
                      "todo",
                      "in_progress",
                      "in_review",
                      "done",
                      "in_progress",
                      "done",
                    ][i % 6],
            assigneeId: (n + i) % 7 === 0 ? null : people[(n + i) % 5]!.id,
            priority: priorityCycle[(n + i) % priorityCycle.length],
            estimate: (n + i) % 4 === 0 ? null : [1, 2, 3, 5, 8][(n + i) % 5],
            labelIds:
              (n + i) % 3 === 0
                ? []
                : [labels[(n + i) % labels.length]!.id, ...((n + i) % 5 === 0 ? [labels[(n + i + 1) % labels.length]!.id] : [])],
            dueDate:
              i === 0 && n % 3 === 0
                ? null
                : date(
                    status === "completed" || status === "archived"
                      ? -120 + n + i
                      : status === "planned"
                        ? 15 + i
                        : ((n * 7 + i * 3) % 75) - 30,
                  ),
          })),
        }),
      ),
    );
  }
  // A few sub-issues and dependencies so relation panels have content.
  for (const project of projects.slice(0, 12)) {
    const tasks = z
      .array(TaskRecord)
      .parse(await execute("projects.task.list", { projectId: project.id }))
      .sort((a, b) => a.number - b.number);
    const [first, second, third] = tasks;
    if (!first || !second || !third) continue;
    await execute("projects.task.update", {
      id: second.id,
      expectedVersion: second.version,
      title: second.title,
      description: second.description,
      assigneeId: second.assigneeId,
      dueDate: second.dueDate,
      status: second.status,
      parentId: first.id,
    });
    await execute("projects.task.update", {
      id: third.id,
      expectedVersion: third.version,
      title: third.title,
      description: third.description,
      assigneeId: third.assigneeId,
      dueDate: third.dueDate,
      status: third.status,
      blockedByIds: [first.id],
    });
  }
  for (const [name, filters] of [
    ["Urgent work", { priority: "urgent" }],
    ["My review queue", { assignment: "mine", status: "in_review" }],
    ["Overdue delivery", { due: "overdue" }],
    ["Unassigned work", { assignment: "unassigned" }],
  ] as const)
    await execute("projects.taskView.create", { name, filters });
  console.log(
    "Created 5 labels, 60 projects, 720 issue-tracked tasks with relations and 4 saved work views.",
  );
  // Desk policies (ADR 0053): a renamed Operations workflow, business hours, SLA targets and rotation.
  const officeHours = { start: "09:00", end: "17:30" };
  const workflow = (names: [string, string, string]) => ({
    statuses: [
      { key: "open", name: names[0], category: "open" },
      { key: "in_progress", name: names[1], category: "open" },
      { key: "waiting", name: names[2], category: "pending" },
      { key: "resolved", name: "Resolved", category: "resolved" },
      { key: "closed", name: "Closed", category: "closed" },
    ],
    defaultStatus: "open",
    reopenStatus: "in_progress",
  });
  await execute("support.desk.publish", {
    expectedRevision: null,
    content: {
      workflows: {
        default: workflow(["Open", "In progress", "Waiting"]),
        queues: [
          {
            queue: "Operations",
            workflow: workflow(["New", "Investigating", "Waiting on customer"]),
          },
        ],
      },
      calendar: {
        timeZone: "Europe/London",
        hours: {
          monday: officeHours,
          tuesday: officeHours,
          wednesday: officeHours,
          thursday: officeHours,
          friday: officeHours,
          saturday: null,
          sunday: null,
        },
      },
      slaPolicies: [
        { queue: null, priority: "urgent", firstResponseMinutes: 60, resolutionMinutes: 480 },
        { queue: null, priority: "high", firstResponseMinutes: 120, resolutionMinutes: 960 },
        { queue: null, priority: null, firstResponseMinutes: 480, resolutionMinutes: 2400 },
      ],
      assignmentRules: [
        {
          kind: "round_robin",
          queue: null,
          memberIds: people.slice(1, 4).map((person) => person.id),
        },
      ],
    },
  });
  const tickets: string[] = [];
  for (let n = 0; n < 96; n++) {
    const project = projects[n % 60]!;
    let ticket = TicketRecord.parse(
      await execute("support.ticket.create", {
        subject: `${["Access review", "Import question", "Delivery clarification", "Training follow-up", "Account handoff", "Workflow adjustment"][n % 6]} · ${companies[n % 60]!.name}`,
        description:
          "Fictional preview support request. The customer needs a clear owner and a documented next step.",
        companyId: project.companyId,
        projectId: project.id,
      }),
    );
    ticket = TicketRecord.parse(
      await execute("support.ticket.update", {
        id: ticket.id,
        expectedVersion: ticket.version,
        subject: ticket.subject,
        description: ticket.description,
        companyId: ticket.companyId,
        projectId: ticket.projectId,
        status: ["open", "in_progress", "waiting", "resolved"][n % 4],
        priority: ["normal", "normal", "high", "low", "urgent"][n % 5],
        queue: ["Delivery", "Access", "Operations"][n % 3],
        assigneeId: n % 6 === 0 ? null : people[n % 5]!.id,
      }),
    );
    if (n % 8 === 0)
      await execute("projects.task.create", {
        projectId: project.id,
        title: `Follow up: ${ticket.subject}`,
        description: "Fictional preview task created from a support ticket.",
        priority: "high",
        references: [{ module: "support", type: "ticket", id: ticket.id }],
      });
    tickets.push(ticket.id);
    if (n % 3 === 0)
      await execute("support.note.create", {
        ticketId: ticket.id,
        body: "Fictional note: linked the delivery project and confirmed who will follow up.",
      });
    if (n % 2 === 0) {
      const current = TicketRecord.parse(
        await execute("support.ticket.get", { id: ticket.id }),
      );
      await execute("support.ticket.recordReply", {
        id: ticket.id,
        expectedVersion: current.version,
        direction: "agent",
      });
    }
  }
  for (const [index, [title, body]] of [
    ["Acknowledge a new request", "Hi {{customer}},\n\nThanks for getting in touch about “{{ticket}}”. I'm looking into it now and will update you shortly.\n\n{{agent}}"],
    ["Ask for an example file", "Hi {{customer}},\n\nCould you share a small example file that shows the problem? It helps us reproduce “{{ticket}}” quickly.\n\n{{agent}}"],
    ["Confirm access changes", "Hi {{customer}},\n\nThe access changes for your team are in place. Let us know if anyone still has trouble signing in.\n\n{{agent}}"],
    ["Waiting on your reply", "Hi {{customer}},\n\nWe're waiting on a reply before we continue with “{{ticket}}”. Reply whenever you're ready.\n\n{{agent}}"],
    ["Resolved: anything else?", "Hi {{customer}},\n\nWe've resolved “{{ticket}}”. If anything else comes up, reply and we'll pick it straight back up.\n\n{{agent}}"],
    ["Schedule a walkthrough", "Hi {{customer}},\n\nHappy to walk through this together. Share two times that suit you this week.\n\n{{agent}}"],
  ].entries())
    await execute(
      "support.cannedReply.create",
      { title, body },
      people[index % 4]!,
    );
  // Four duplicates merged into earlier tickets, one of them unmerged again, and eight related links.
  for (let n = 0; n < 4; n++) {
    const [source, target] = await Promise.all(
      [tickets[90 + n]!, tickets[n * 6]!].map(async (id) =>
        TicketRecord.parse(await execute("support.ticket.get", { id })),
      ),
    );
    const merged = await execute("support.ticket.merge", {
      sourceId: source!.id,
      sourceExpectedVersion: source!.version,
      targetId: target!.id,
      targetExpectedVersion: target!.version,
    });
    if (n === 3)
      await execute("support.ticket.unmerge", {
        id: source!.id,
        expectedVersion: (merged as { source: { version: number } }).source
          .version,
      });
  }
  for (let n = 0; n < 8; n++)
    await execute("support.ticket.relate", {
      id: tickets[n * 3 + 1]!,
      relatedId: tickets[n * 3 + 2]!,
    });
  console.log(
    "Published desk policies; created 6 canned replies, 3 merged tickets (1 unmerged) and 8 related ticket links.",
  );
  const spaces: z.infer<typeof DocumentSpace>[] = [];
  for (const name of [
    "Delivery playbooks",
    "Customer knowledge",
    "Team decisions",
  ])
    spaces.push(
      DocumentSpace.parse(
        await execute("documents.space.create", {
          name,
          visibility: "workspace",
        }),
      ),
    );
  const documents: z.infer<typeof DocumentRecord>[] = [];
  for (let n = 0; n < 72; n++) {
    const project = projects[n % 60]!;
    const body = `# ${project.name}\n\nFictional preview document for exploring a populated workspace.\n\n## Decision and next steps\n\n- [x] Confirm the delivery owner\n- [ ] Review outstanding questions\n- [ ] Share the handoff with the team\n\n## Working notes\n\nKeep the customer context, project deadline and support follow-up connected.\n\nThis sample contains no real customer information.${
      // A few pages link to their company or to an earlier brief (ADR 0051 backlinks).
      n % 8 === 0
        ? `\n\nCustomer: [${companies[n % 60]!.name}](/crm?recordModule=crm&recordType=company&recordId=${project.companyId})`
        : n % 12 === 1
          ? `\n\nSee the [related brief](/documents?documentId=${documents[n - 1]!.id}).`
          : ""
    }`;
    const doc = DocumentRecord.parse(
      await execute("documents.document.create", {
        spaceId: spaces[n % 3]!.id,
        title: `${["Delivery brief", "Launch checklist", "Decision log", "Handoff guide", "Review notes", "Operating procedure"][n % 6]} · ${companies[n % 60]!.name}`,
        folder: ["Playbooks", "Reviews", "Handoffs"][n % 3],
        projectId: project.id,
        companyId: project.companyId,
        body,
      }),
    );
    documents.push(doc);
    if (n % 6 === 0)
      await execute("documents.document.update", {
        id: doc.id,
        expectedVersion: doc.version,
        title: doc.title,
        folder: doc.folder,
        projectId: doc.projectId,
        companyId: doc.companyId,
        ticketId: null,
        body:
          body +
          "\n\nRevision note: clarified the acceptance review and next owner.",
      });
  }
  await execute("documents.document.create", {
    spaceId: spaces[2]!.id,
    title: "Decision record template",
    folder: "Templates",
    template: true,
    body: "# {{title}}\n\nDecided on {{date}} by {{author}}.\n\n## Context\n\n## Decision\n\n## Follow-up\n\n- [ ] Share the decision with the team",
  });
  // Fictional comment threads: an editor asks the owner, the owner replies.
  for (let n = 0; n < 4; n++) {
    const started = DocumentCommentResult.parse(
      await execute(
        "documents.comment.create",
        {
          documentId: documents[n]!.id,
          body: [
            "Can you confirm the delivery owner before Friday?",
            "The acceptance review step needs a date.",
            "Is the support handoff already scheduled?",
            "Please check the checklist against the latest decision.",
          ][n],
          mentionIds: [people[0]!.id],
        },
        people[1 + (n % 4)]!,
      ),
    );
    const reply = DocumentCommentResult.parse(
      await execute("documents.comment.create", {
        documentId: documents[n]!.id,
        threadId: started.thread.id,
        body: "Fictional reply: confirmed and noted in the brief.",
      }),
    );
    if (n === 3)
      await execute("documents.thread.resolve", {
        id: reply.thread.id,
        expectedVersion: reply.thread.version,
        resolved: true,
      });
  }
  console.log(
    "Created 96 support tickets, 72 linked documents (15 with backlinks), one template and 4 comment threads.",
  );
  let messageCount = 0;
  for (const [index, name] of [
    "Delivery",
    "Customer success",
    "Operations",
    "Product decisions",
    "Launch reviews",
    "Support handoffs",
    "Team updates",
    "Leadership planning",
  ].entries()) {
    const channel = ChannelRecord.parse(
      await execute("messaging.channel.create", {
        name,
        visibility: index === 7 ? "private" : "workspace",
        projectId: index < 4 ? projects[index]!.id : null,
      }),
    );
    for (let n = 0; n < 36; n++) {
      const doc = documents[(index * 9 + n) % documents.length]!;
      const message = MessageRecord.parse(
        await execute(
          "messaging.message.send",
          {
            channelId: channel.id,
            body: `${["Decision recorded", "Review requested", "Handoff ready", "Owner confirmed", "Follow-up needed", "Checklist updated"][n % 6]}: ${companies[(index * 8 + n) % 64]!.name}. ${["The delivery checklist is ready for review.", "Please capture the remaining decision before the deadline.", "The linked brief has the customer context and next steps."][n % 3]}\n\nFictional preview discussion.`,
            documentId: n % 4 === 0 ? doc.id : null,
            mentionIds: n % 9 === 0 ? [people[0]!.id] : [],
          },
          index === 7 ? people[0]! : people[n % 5]!,
        ),
      );
      messageCount++;
      if (n % 4 === 0) {
        await execute(
          "messaging.message.send",
          {
            channelId: channel.id,
            parentId: message.id,
            body: "Fictional reply: reviewed the context and added the next action to the delivery project.",
          },
          people[0]!,
        );
        messageCount++;
      }
    }
  }
  // Direct messages and the mentions above fill the owner's unified inbox (ADR 0054).
  for (const person of people.slice(1, 4)) {
    const direct = ChannelRecord.parse(
      await execute("messaging.direct.open", { userId: people[0]!.id }, person),
    );
    await execute(
      "messaging.message.send",
      {
        channelId: direct.id,
        body: "Fictional preview direct message: could you review the handoff notes before Friday?",
      },
      person,
    );
    messageCount++;
  }
  const inbox = NotificationPage.parse(
    await execute("workspace.notification.list", { limit: 100 }),
  );
  for (const row of inbox.rows.slice(-2))
    await execute("workspace.notification.acknowledge", { id: row.id });
  console.log(
    `Filled the owner's inbox with ${inbox.rows.length} notifications (2 already done).`,
  );
  // Calendar (ADR 0050): one team calendar, five personal calendars, 39 events.
  const zone = "America/Chicago";
  const calendarsOf = new Map<string, z.infer<typeof EnsuredCalendars>>();
  for (const person of people.slice(0, 5))
    calendarsOf.set(
      person.id,
      EnsuredCalendars.parse(await execute("calendar.calendar.ensure", {}, person)),
    );
  const team = calendarsOf.get(people[0]!.id)!.teamCalendarId;
  const editors = people.slice(1, 5).map((p) => p.id);
  const at = (offset: number, time: string | null) => ({ date: date(offset), time });
  const weekdayOf = (offset: number) => {
    const day = new Date(base);
    day.setDate(day.getDate() + offset);
    return ((day.getDay() + 6) % 7) + 1;
  };
  const created: { id: string; attendees: string[] }[] = [];
  async function event(input: Record<string, unknown>, person = people[0]!) {
    const result = EventResult.parse(
      await execute("calendar.event.create", { timeZone: zone, ...input }, person),
    );
    created.push({
      id: result.id,
      attendees: ((input["attendees"] as { members?: string[] } | undefined)?.members ?? []),
    });
    return result;
  }
  const standup = await event({
    calendarId: team,
    title: "Delivery standup",
    description: "Fictional preview meeting. **Yesterday, today, blockers.**",
    start: at(-21, "09:30"),
    end: at(-21, "09:45"),
    recurrence: { frequency: "weekly", weekdays: [...new Set([weekdayOf(-21), 1, 3, 5])].sort(), until: null },
    attendees: { members: editors, contacts: [] },
    reminderMinutes: 10,
  });
  await event({
    calendarId: team,
    title: "Weekly planning",
    start: at(-14, "14:00"),
    end: at(-14, "15:00"),
    recurrence: { frequency: "weekly", weekdays: [weekdayOf(-14)], until: date(70) },
    attendees: { members: people.map((p) => p.id), contacts: [] },
    links: [{ kind: "project", id: projects[0]!.id }],
  });
  await event({
    calendarId: team,
    title: "Monthly portfolio review",
    start: at(-30, "16:00"),
    end: at(-30, "17:00"),
    recurrence: { frequency: "monthly", until: null },
    location: "Main room",
    reminderMinutes: 30,
  });
  await event({
    calendarId: team,
    title: "Team offsite",
    allDay: true,
    start: at(12, null),
    end: at(13, null),
    location: "Fictional lakeside venue",
  });
  for (let n = 0; n < 20; n++) {
    const offset = -10 + n * 2;
    const hour = 10 + (n % 6);
    const kind = ["project", "deal", "ticket", "document"][n % 4]!;
    const id =
      kind === "project"
        ? projects[n % 60]!.id
        : kind === "deal"
          ? deals[n % 80]!.id
          : kind === "ticket"
            ? tickets[n % 96]!
            : documents[n % documents.length]!.id;
    await event(
      {
        calendarId: team,
        title: `${["Kickoff", "Renewal call", "Ticket review", "Brief walkthrough"][n % 4]} · ${companies[n % 64]!.name}`,
        description: "Fictional preview event linked to the related record.",
        start: at(offset, `${String(hour).padStart(2, "0")}:00`),
        end: at(offset, `${String(hour).padStart(2, "0")}:45`),
        location: n % 3 ? "Video call" : "North room",
        attendees: {
          members: [editors[n % 4]!, editors[(n + 1) % 4]!],
          contacts: n % 4 === 1 ? [contacts[n * 2]!.id] : [],
        },
        links: [{ kind, id }],
        reminderMinutes: n % 2 ? 15 : null,
      },
      people[1 + (n % 4)]!,
    );
  }
  for (const [index, person] of people.slice(0, 5).entries())
    for (let n = 0; n < 3; n++)
      await event(
        {
          calendarId: calendarsOf.get(person.id)!.personalCalendarId,
          title: ["Focus time", "One-to-one", "Personal admin"][n]!,
          start: at(index + n * 3, "08:00"),
          end: at(index + n * 3, "09:00"),
        },
        person,
      );
  // Sharing: one calendar visible to the workspace, one shared for editing.
  await execute(
    "calendar.calendar.share",
    {
      id: calendarsOf.get(people[1]!.id)!.personalCalendarId,
      expectedVersion: 1,
      visibility: "workspace",
      grants: [],
    },
    people[1]!,
  );
  await execute("calendar.calendar.share", {
    id: calendarsOf.get(people[0]!.id)!.personalCalendarId,
    expectedVersion: 1,
    visibility: "private",
    grants: [{ userId: people[2]!.id, access: "edit" }],
  });
  await execute("calendar.occurrence.update", {
    eventId: standup.id,
    date: date(-21),
    expectedVersion: 1,
    cancelled: true,
  });
  let responses = 0;
  for (const [n, item] of created.entries())
    for (const [i, attendee] of item.attendees.slice(0, 2).entries()) {
      const pick = (n * 2 + i) % 5;
      if (pick === 4) continue; // left unanswered
      await execute(
        "calendar.attendance.respond",
        {
          eventId: item.id,
          response: ["accepted", "accepted", "tentative", "declined"][pick],
          expectedVersion: 1,
        },
        people.find((p) => p.id === attendee)!,
      );
      responses++;
    }
  console.log(
    `Created 6 calendars with ${created.length} events and ${responses} attendance responses.`,
  );
  // Trusted adapters (signed alert intake, Slack capture) call these actions
  // as named services. The fixture uses the same actions; nothing is received
  // from, or sent to, a real monitoring system or Slack workspace.
  async function asService(
    service: string,
    permissions: string[],
    name: string,
    input: unknown,
  ) {
    return platform.runtime.execute(
      name,
      input,
      {
        organizationId: config.organizationId,
        actor: { kind: "service", id: service },
        permissions,
      },
      `populated-preview:${++sequence}`,
    );
  }
  await execute("ops.source.create", {
    key: "production",
    name: "Production monitoring",
    autoTicket: true,
    ticketSeverity: "critical",
  });
  await execute("ops.source.create", {
    key: "staging",
    name: "Staging checks",
  });
  const minutesAgo = (minutes: number) =>
    new Date(Date.now() - minutes * 60_000).toISOString();
  const alerts = [
    ["production", "HighErrorRate", "critical", "api", "Error rate above 5% on the API", [180]],
    ["production", "QueueBacklog", "error", "worker", "Job queue backlog above threshold", [300, 240]],
    ["production", "DiskUsage", "warning", "database", "Database disk usage above 80%", [90]],
    ["production", "CertificateRenewal", "info", "web", "Certificate renewed ahead of expiry", [1440, 1430]],
    ["staging", "SlowResponses", "warning", "api", "p95 latency above 800 ms on staging", [45]],
    ["staging", "SyncFailures", "error", "integrations", "Repeated sync failures on staging", [600, 560]],
  ] as const;
  for (const [sourceKey, name, severity, service, title, times] of alerts)
    for (const [index, minutes] of times.entries())
      await asService("ops.alerts", ["ops:ingest", "support:write"], "ops.alert.ingest", {
        sourceKey,
        alert: {
          version: 1,
          name,
          fingerprint: `${service}:${name}`,
          severity,
          status: index === 0 ? "firing" : "resolved",
          title,
          text: "Fictional preview alert. No monitoring system sent this.",
          labels: {
            service,
            environment: sourceKey,
            release: "preview-fixture",
          },
          url: null,
          timestamp: minutesAgo(minutes),
        },
      });
  const ruleIds = [
    "5b0f4f2e-3c55-4d34-9a43-8b1f6c2d4e01",
    "5b0f4f2e-3c55-4d34-9a43-8b1f6c2d4e02",
  ];
  await execute("automations.configuration.publish", {
    expectedRevision: null,
    content: {
      automations: [
        {
          id: ruleIds[0],
          name: "Kickoff ticket when a deal is won",
          enabled: true,
          event: "crm.deal.won",
          conditions: [],
          action: "support.ticket.create",
          input: [
            { property: "subject", value: "Schedule the customer kickoff" },
            {
              property: "description",
              value: "Agree the kickoff date and owner with the new customer.",
            },
            { property: "companyId", field: "customerId" },
          ],
        },
        {
          id: ruleIds[1],
          name: "Follow up reopened critical alerts",
          enabled: true,
          event: "ops.alert.changed",
          conditions: [
            { field: "severity", operator: "equals", value: "critical" },
            { field: "change", operator: "equals", value: "reopened" },
          ],
          action: "support.ticket.create",
          input: [
            { property: "subject", value: "Critical alert reopened" },
            {
              property: "description",
              value: "Check the Ops alert history before closing this ticket.",
            },
          ],
        },
      ],
    },
  });
  const memoryChannel = z
    .object({ id: z.string() })
    .parse(
      await execute("memory.channel.create", {
        teamId: "TPREVIEW1",
        channelId: "CPREVIEW1",
        name: "Customer feedback",
        workspaceUrl: "https://preview-fixture.slack.com",
      }),
    );
  const rootSeconds = Math.floor(Date.now() / 1000) - 7200;
  const thread = [
    "Fictional preview thread: a customer asked whether project exports can include closed tasks.",
    "We currently export open work only. Closed tasks would need a date filter so files stay small.",
    "Agreed. Let's capture it as a brief and confirm the size limit before anyone starts.",
  ];
  for (const [index, text] of thread.entries()) {
    const ts = `${rootSeconds + index * 300}.000100`;
    await asService("memory.slack", ["memory:capture"], "memory.message.capture", {
      teamId: "TPREVIEW1",
      channelId: "CPREVIEW1",
      ts,
      rootTs: `${rootSeconds}.000100`,
      revision: ts,
      authorId: `UPREVIEW${index % 2}`,
      text,
      deleted: false,
    });
  }
  const ThreadRef = z.object({
    id: z.string(),
    version: z.number(),
    sourceVersion: z.number(),
  });
  let captured = z
    .array(ThreadRef)
    .parse(
      await execute("memory.thread.list", { channelId: memoryChannel.id }),
    )[0]!;
  await execute("memory.brief.save", {
    id: captured.id,
    expectedVersion: captured.version,
    brief: {
      title: "Include closed tasks in project exports",
      problem:
        "Customers want project exports to include closed tasks, not only open work.",
      constraints: "Keep exports small; closed tasks need a date filter.",
      acceptanceCriteria:
        "An export can include tasks closed within a chosen date range.",
      openQuestions: "What is the largest export we should allow?",
    },
  });
  captured = ThreadRef.parse(
    await execute("memory.thread.get", { id: captured.id }),
  );
  await execute("memory.brief.approve", {
    id: captured.id,
    expectedVersion: captured.version,
    sourceVersion: captured.sourceVersion,
  });
  console.log(
    "Created 2 alert sources with 6 alerts (1 automatic ticket), 2 published automations and 1 captured conversation with a published brief.",
  );
  console.log(
    `Fictional preview ready at ${config.baseURL}. Sign in as owner@preview.example.test using OWNEVERYTHING_PREVIEW_PASSWORD. No external providers were called.`,
  );
} finally {
  await platform.close();
}
