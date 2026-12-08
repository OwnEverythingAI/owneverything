import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { z } from "zod";
import {
  CompanyRecord,
  ContactRecord,
  CrmCustomRecord,
  CrmObject,
  DealRecord,
  DocumentBacklinkPage,
  DocumentRecord,
  DocumentSpace,
  EnsuredCalendars,
  EventResult,
  InboxProviderPort,
  InboxResult,
  InboxSetup,
  InboxSyncPage,
  InboxThread,
  PLUGIN_API_VERSION,
  TicketRecord,
  type InboxProvider,
  type RecordReference,
} from "@owneverything/contracts";
import type { ServerPlugin } from "@owneverything/core";
import type { ActionClient } from "@owneverything/core/web";
import { composeModules } from "@owneverything/host/compose";
import { webModule as crmWeb } from "@owneverything/mod-crm/web";
import { webModule as documentsWeb } from "@owneverything/mod-documents/web";
import { createInboxServerPlugin } from "@owneverything/mod-inbox/server";
import { runInboxOnce } from "@owneverything/mod-inbox/worker";
import { webModule as supportWeb } from "@owneverything/mod-support/web";
import {
  call,
  createMember,
  createTestPlatform,
  enableApps,
  servicePrincipal,
  skipWithoutDatabase,
  type Platform,
} from "@owneverything/testing";
import { defaultPlugins } from "./platform.ts";
import { rolePermissions } from "./role-permissions.ts";

const { skip } = skipWithoutDatabase();
const ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");

function makeActionClient(
  platform: Platform,
  principal: Parameters<Platform["runtime"]["execute"]>[2],
): ActionClient {
  return {
    permissions: principal.permissions,
    execute: (action, input, key) =>
      platform.runtime.execute(
        action,
        input,
        principal,
        key ?? randomUUID(),
      ),
  };
}

test("host composition registers Node-safe CRM recordTimeline contributions and validates permission/uniqueness", () => {
  const composed = composeModules([crmWeb, supportWeb, documentsWeb]);
  const timelines = composed.flatMap((mod) =>
    (mod.recordTimeline ?? []).map((entry) => ({
      module: mod.manifest.name,
      id: entry.id,
      target: entry.target,
      permission: entry.permission,
    })),
  );
  assert.deepEqual(
    timelines.map((t) => `${t.module}:${t.id}`).sort(),
    [
      "documents:documents-crm-timeline",
      "support:support-crm-timeline",
    ],
  );
  assert.ok(timelines.every((t) => t.target.module === "crm"));

  assert.throws(
    () =>
      composeModules([
        {
          ...supportWeb,
          recordTimeline: [
            ...supportWeb.recordTimeline!,
            supportWeb.recordTimeline![0]!,
          ],
        },
      ]),
    /duplicate|already/i,
  );
});

test(
  "inbox.thread.listForRecord enforces private/shared mailbox ACLs, matches company & stored contact emails, and prevents cross-tenant leakage",
  { skip },
  async () => {
    const messagesByEmail = new Map<string, z.infer<typeof InboxSyncPage>>();
    const provider: InboxProvider = {
      sync: async (input) => {
        const stored = messagesByEmail.get(input.expectedEmail);
        if (stored) return stored;
        return InboxSyncPage.parse({
          messages: [],
          deletedIds: [],
          complete: true,
          cursor: {
            phase: "history",
            historyId: "1",
            pageToken: null,
            baseline: null,
          },
        });
      },
      send: async () => ({ id: "sent-mock" }),
    };

    const mockMailPlugin: ServerPlugin = {
      manifest: {
        name: "test-timeline-mail",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: [InboxProviderPort.key],
      },
      install({ ports }) {
        ports.provide("test-timeline-mail", InboxProviderPort, provider);
      },
    };

    const plugins = [
      ...defaultPlugins.filter(
        (p) => !["inbox", "inbox-gmail"].includes(p.manifest.name),
      ),
      createInboxServerPlugin({
        rolePermissions,
        encryptionKey: ENCRYPTION_KEY,
        googleClientId: "test-client",
        callbackUrl: "https://workspace.test/api/inbox/google/callback",
      }),
      mockMailPlugin,
    ];

    const { platform, organizationId, close } = await createTestPlatform({
      plugins,
      enableApps: ["crm", "inbox"],
    });
    const otherOrg = randomUUID();
    await enableApps(platform, otherOrg, ["crm", "inbox"]);

    try {
      const owner = await createMember(platform, organizationId, "owner", {
        name: "Owner User",
        rolePermissions,
      });
      const editor = await createMember(platform, organizationId, "editor", {
        name: "Editor User",
        rolePermissions,
      });
      const otherMember = await createMember(
        platform,
        organizationId,
        "editor",
        {
          name: "Other Editor",
          rolePermissions,
        },
      );
      const outsider = await createMember(platform, otherOrg, "owner", {
        name: "Foreign Owner",
        rolePermissions,
      });

      const asOwner = call(platform, owner.principal);
      const asEditor = call(platform, editor.principal);
      const asOther = call(platform, otherMember.principal);
      const asOutsider = call(platform, outsider.principal);

      const company = CompanyRecord.parse(
        await asOwner("crm.company.create", {
          name: "Acme Mail Corp",
          domain: "acmemops.example",
        }),
      );
      const contact = ContactRecord.parse(
        await asOwner("crm.contact.create", {
          displayName: "Alice Inbox",
          email: "Alice@Acmemops.Example",
          companyId: company.id,
        }),
      );
      const lookalikeContact = ContactRecord.parse(
        await asOwner("crm.contact.create", {
          displayName: "Evil Lookalike",
          email: "alice@acmemops.example.net",
          companyId: company.id,
        }),
      );

      async function connectMailbox(
        exec: ReturnType<typeof call>,
        org: string,
        name: string,
        email: string,
        memberIds: string[],
        messages: Array<{
          id: string;
          threadId: string;
          from: string;
          to: string;
          subject: string;
          text: string;
          sentAt: string;
        }>,
      ) {
        messagesByEmail.set(
          email,
          InboxSyncPage.parse({
            messages: messages.map((m) => ({
              ...m,
              internetMessageId: `<${m.id}@mail.test>`,
              outbound: false,
              hasAttachments: false,
            })),
            deletedIds: [],
            complete: true,
            cursor: {
              phase: "history",
              historyId: "1",
              pageToken: null,
              baseline: null,
            },
          }),
        );
        const created = InboxResult.parse(
          await exec("inbox.mailbox.create", { name }),
        );
        const state = (await exec("inbox.oauth.start", {
          id: created.id,
          expectedVersion: 1,
        })) as { url: string };
        const stateId = new URL(state.url).searchParams.get("state")!;
        await exec("inbox.oauth.consume", { id: stateId });
        await call(
          platform,
          servicePrincipal(org, ["inbox:run"], "inbox.oauth"),
        )("inbox.oauth.complete", {
          id: stateId,
          email,
          refreshToken: "refresh-token",
        });
        const setup = InboxSetup.parse(await exec("inbox.setup.get", {}));
        const box = setup.mailboxes.find((m) => m.id === created.id)!;
        if (memberIds.length > 0) {
          await exec("inbox.mailbox.update", {
            id: box.id,
            expectedVersion: box.version,
            name: box.name,
            enabled: true,
            memberIds,
          });
        }
        const latest = InboxSetup.parse(await exec("inbox.setup.get", {}))
          .mailboxes.find((m) => m.id === created.id)!;
        await exec("inbox.mailbox.sync", {
          id: latest.id,
          expectedVersion: latest.version,
        });
        await runInboxOnce(platform, org, ENCRYPTION_KEY);
        return latest.id;
      }

      // 1. Shared mailbox accessible by owner + editor (NOT otherMember)
      const sharedBoxId = await connectMailbox(
        asOwner,
        organizationId,
        "Shared Sales",
        "sales@workspace.test",
        [editor.userId],
        [
          {
            id: "msg-shared-1",
            threadId: "thr-shared-1",
            from: "Alice <alice@acmemops.example>",
            to: "sales@workspace.test",
            subject: "Shared Q4 Renewal",
            text: "Ready to review the order form.",
            sentAt: new Date(Date.now() + 1000).toISOString(),
          },
        ],
      );

      // 2. Private mailbox owned only by owner (editor has NO access)
      const privateBoxId = await connectMailbox(
        asOwner,
        organizationId,
        "Owner Private",
        "owner-private@workspace.test",
        [],
        [
          {
            id: "msg-priv-1",
            threadId: "thr-priv-1",
            from: "CEO <alice@acmemops.example>",
            to: "owner-private@workspace.test",
            subject: "Confidential Executive Thread",
            text: "Private terms.",
            sentAt: new Date(Date.now() + 2000).toISOString(),
          },
        ],
      );

      const sharedThreads = z
        .array(InboxThread)
        .parse(await asOwner("inbox.thread.list", { mailboxId: sharedBoxId }));
      const privateThreads = z
        .array(InboxThread)
        .parse(await asOwner("inbox.thread.list", { mailboxId: privateBoxId }));
      assert.equal(sharedThreads.length, 1);
      assert.equal(privateThreads.length, 1);

      // Link both threads to company
      await asOwner("inbox.thread.update", {
        id: sharedThreads[0]!.id,
        expectedVersion: sharedThreads[0]!.version,
        companyId: company.id,
      });
      await asOwner("inbox.thread.update", {
        id: privateThreads[0]!.id,
        expectedVersion: privateThreads[0]!.version,
        companyId: company.id,
      });

      // Company filter: owner sees both; editor sees ONLY shared; otherMember sees []; outsider sees []
      const ownerCompanyThreads = z.array(InboxThread).parse(
        await asOwner("inbox.thread.listForRecord", {
          recordModule: "crm",
          recordType: "company",
          recordId: company.id,
        }),
      );
      assert.equal(ownerCompanyThreads.length, 2);

      const editorCompanyThreads = z.array(InboxThread).parse(
        await asEditor("inbox.thread.listForRecord", {
          recordModule: "crm",
          recordType: "company",
          recordId: company.id,
        }),
      );
      assert.deepEqual(
        editorCompanyThreads.map((t) => t.subject),
        ["Shared Q4 Renewal"],
      );

      const otherCompanyThreads = z.array(InboxThread).parse(
        await asOther("inbox.thread.listForRecord", {
          recordModule: "crm",
          recordType: "company",
          recordId: company.id,
        }),
      );
      assert.deepEqual(otherCompanyThreads, []);

      const outsiderCompanyThreads = z.array(InboxThread).parse(
        await asOutsider("inbox.thread.listForRecord", {
          recordModule: "crm",
          recordType: "company",
          recordId: company.id,
        }),
      );
      assert.deepEqual(outsiderCompanyThreads, []);

      // Contact filter: matches stored contact email case-insensitively, respects private mailbox ACL
      const editorContactThreads = z.array(InboxThread).parse(
        await asEditor("inbox.thread.listForRecord", {
          recordModule: "crm",
          recordType: "contact",
          recordId: contact.id,
        }),
      );
      assert.deepEqual(
        editorContactThreads.map((t) => t.subject),
        ["Shared Q4 Renewal"],
      );

      // Lookalike email domain does NOT match alice@acmemops.example
      const lookalikeThreads = z.array(InboxThread).parse(
        await asOwner("inbox.thread.listForRecord", {
          recordModule: "crm",
          recordType: "contact",
          recordId: lookalikeContact.id,
        }),
      );
      assert.deepEqual(lookalikeThreads, []);

      // Caller without person:read gets [] for contact lookup
      const noPersonReadPrincipal = {
        ...editor.principal,
        permissions: editor.principal.permissions.filter(
          (p) => p !== "person:read",
        ),
      };
      const restrictedContactThreads = z.array(InboxThread).parse(
        await call(platform, noPersonReadPrincipal)(
          "inbox.thread.listForRecord",
          {
            recordModule: "crm",
            recordType: "contact",
            recordId: contact.id,
          },
        ),
      );
      assert.deepEqual(restrictedContactThreads, []);
    } finally {
      await close();
    }
  },
);

test(
  "calendar.event.listForRecord enforces private personal calendar ACLs across deal, contact, and company links",
  { skip },
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: defaultPlugins,
      enableApps: ["crm", "calendar"],
    });
    const otherOrg = randomUUID();
    await enableApps(platform, otherOrg, ["crm", "calendar"]);

    try {
      const owner = await createMember(platform, organizationId, "owner", {
        name: "Cal Owner",
        rolePermissions,
      });
      const editor = await createMember(platform, organizationId, "editor", {
        name: "Cal Editor",
        rolePermissions,
      });
      const peer = await createMember(platform, organizationId, "editor", {
        name: "Cal Peer",
        rolePermissions,
      });
      const outsider = await createMember(platform, otherOrg, "owner", {
        name: "Foreign Cal",
        rolePermissions,
      });

      const asOwner = call(platform, owner.principal);
      const asEditor = call(platform, editor.principal);
      const asPeer = call(platform, peer.principal);
      const asOutsider = call(platform, outsider.principal);

      const ownerCals = EnsuredCalendars.parse(
        await asOwner("calendar.calendar.ensure", {}),
      );
      const company = CompanyRecord.parse(
        await asOwner("crm.company.create", { name: "Cal Co" }),
      );
      const otherCompany = CompanyRecord.parse(
        await asOwner("crm.company.create", { name: "Unrelated Co" }),
      );
      const contact = ContactRecord.parse(
        await asOwner("crm.contact.create", {
          displayName: "Cal Contact",
          email: "cal@example.test",
          companyId: company.id,
        }),
      );
      const deal = DealRecord.parse(
        await asOwner("crm.deal.create", {
          name: "Cal Deal",
          companyId: company.id,
          contactId: contact.id,
          valueMinor: 50000,
          currency: "USD",
        }),
      );
      const otherDeal = DealRecord.parse(
        await asOwner("crm.deal.create", {
          name: "Other Deal",
          companyId: otherCompany.id,
          valueMinor: 10000,
          currency: "USD",
        }),
      );

      // 1. Team calendar event linked to deal + contact
      const teamEvent = EventResult.parse(
        await asOwner("calendar.event.create", {
          calendarId: ownerCals.teamCalendarId,
          title: "Team Deal Kickoff",
          description: "",
          timeZone: "UTC",
          start: { date: "2026-12-01", time: "10:00" },
          end: { date: "2026-12-01", time: "11:00" },
          location: "Zoom",
          attendees: { members: [], contacts: [contact.id] },
          links: [{ kind: "deal", id: deal.id }],
        }),
      );

      // 2. Owner's private personal calendar event (NOT shared with editor/peer)
      EventResult.parse(
        await asOwner("calendar.event.create", {
          calendarId: ownerCals.personalCalendarId,
          title: "Private 1:1 Prep",
          description: "",
          timeZone: "UTC",
          start: { date: "2026-12-02", time: "10:00" },
          end: { date: "2026-12-02", time: "11:00" },
          location: "Private",
          attendees: { members: [], contacts: [contact.id] },
          links: [{ kind: "deal", id: deal.id }],
        }),
      );

      // 3. Owner's private personal calendar event where editor IS invited as attendee
      EventResult.parse(
        await asOwner("calendar.event.create", {
          calendarId: ownerCals.personalCalendarId,
          title: "Invited Private Sync",
          description: "",
          timeZone: "UTC",
          start: { date: "2026-12-03", time: "10:00" },
          end: { date: "2026-12-03", time: "11:00" },
          location: "Room B",
          attendees: { members: [editor.userId], contacts: [] },
          links: [{ kind: "deal", id: deal.id }],
        }),
      );

      // 4. Event for otherCompany / otherDeal (must never leak)
      EventResult.parse(
        await asOwner("calendar.event.create", {
          calendarId: ownerCals.teamCalendarId,
          title: "Other Company Event",
          description: "",
          timeZone: "UTC",
          start: { date: "2026-12-04", time: "10:00" },
          end: { date: "2026-12-04", time: "11:00" },
          location: "",
          links: [{ kind: "deal", id: otherDeal.id }],
        }),
      );

      const titleList = (rows: unknown) =>
        (rows as Array<{ title: string }>).map((r) => r.title).sort();

      // Deal query
      assert.deepEqual(
        titleList(
          await asOwner("calendar.event.listForRecord", {
            recordModule: "crm",
            recordType: "deal",
            recordId: deal.id,
          }),
        ),
        ["Invited Private Sync", "Private 1:1 Prep", "Team Deal Kickoff"],
      );
      assert.deepEqual(
        titleList(
          await asEditor("calendar.event.listForRecord", {
            recordModule: "crm",
            recordType: "deal",
            recordId: deal.id,
          }),
        ),
        ["Invited Private Sync", "Team Deal Kickoff"],
      );
      assert.deepEqual(
        titleList(
          await asPeer("calendar.event.listForRecord", {
            recordModule: "crm",
            recordType: "deal",
            recordId: deal.id,
          }),
        ),
        ["Team Deal Kickoff"],
      );

      // Contact query
      assert.deepEqual(
        titleList(
          await asOwner("calendar.event.listForRecord", {
            recordModule: "crm",
            recordType: "contact",
            recordId: contact.id,
          }),
        ),
        ["Private 1:1 Prep", "Team Deal Kickoff"],
      );
      assert.deepEqual(
        titleList(
          await asEditor("calendar.event.listForRecord", {
            recordModule: "crm",
            recordType: "contact",
            recordId: contact.id,
          }),
        ),
        ["Team Deal Kickoff"],
      );

      // Company query (resolves contacts + deals in company)
      assert.deepEqual(
        titleList(
          await asEditor("calendar.event.listForRecord", {
            recordModule: "crm",
            recordType: "company",
            recordId: company.id,
          }),
        ),
        ["Invited Private Sync", "Team Deal Kickoff"],
      );

      // Granting view access on personal calendar exposes Private 1:1 Prep to peer
      await asOwner("calendar.calendar.share", {
        id: ownerCals.personalCalendarId,
        expectedVersion: 1,
        visibility: "private",
        grants: [{ userId: peer.userId, access: "view" }],
      });
      assert.deepEqual(
        titleList(
          await asPeer("calendar.event.listForRecord", {
            recordModule: "crm",
            recordType: "contact",
            recordId: contact.id,
          }),
        ),
        ["Private 1:1 Prep", "Team Deal Kickoff"],
      );

      // Cross-tenant isolation
      assert.deepEqual(
        await asOutsider("calendar.event.listForRecord", {
          recordModule: "crm",
          recordType: "company",
          recordId: company.id,
        }),
        [],
      );

      // Missing person:read + deal:read yields [] for company without leaking
      const restrictedPrincipal = {
        ...editor.principal,
        permissions: editor.principal.permissions.filter(
          (p) => p !== "person:read" && p !== "deal:read",
        ),
      };
      assert.deepEqual(
        await call(platform, restrictedPrincipal)("calendar.event.listForRecord", {
          recordModule: "crm",
          recordType: "company",
          recordId: company.id,
        }),
        [],
      );
      assert.ok(teamEvent.id);
    } finally {
      await close();
    }
  },
);

test(
  "support.ticket.list company filter and documents.backlink.list enforce permissions, space ACLs, and zero cross-module leakage",
  { skip },
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: defaultPlugins,
      enableApps: ["crm", "support", "documents"],
    });
    const otherOrg = randomUUID();
    await enableApps(platform, otherOrg, ["crm", "support", "documents"]);

    try {
      const owner = await createMember(platform, organizationId, "owner", {
        name: "Doc Owner",
        rolePermissions,
      });
      const editor = await createMember(platform, organizationId, "editor", {
        name: "Doc Editor",
        rolePermissions,
      });
      const outsider = await createMember(platform, otherOrg, "owner", {
        name: "Foreign Doc",
        rolePermissions,
      });

      const asOwner = call(platform, owner.principal);
      const asEditor = call(platform, editor.principal);
      const asOutsider = call(platform, outsider.principal);

      const companyA = CompanyRecord.parse(
        await asOwner("crm.company.create", { name: "Alpha Support Co" }),
      );
      const companyB = CompanyRecord.parse(
        await asOwner("crm.company.create", { name: "Beta Other Co" }),
      );
      const contactA = ContactRecord.parse(
        await asOwner("crm.contact.create", {
          displayName: "Alpha Contact",
          email: "alpha@support.test",
          companyId: companyA.id,
        }),
      );
      const dealA = DealRecord.parse(
        await asOwner("crm.deal.create", {
          name: "Alpha Deal",
          companyId: companyA.id,
          valueMinor: 20000,
          currency: "USD",
        }),
      );

      // Custom object & custom record for document backlink test
      const customObj = CrmObject.parse(
        await asOwner("crm.object.create", { name: "Subscriptions" }),
      );
      const customRec = CrmCustomRecord.parse(
        await asOwner("crm.record.create", {
          objectId: customObj.id,
          title: "Enterprise Sub #1",
        }),
      );

      // Support tickets
      const ticketA = TicketRecord.parse(
        await asOwner("support.ticket.create", {
          subject: "Alpha Ticket",
          description: "Alpha billing issue",
          companyId: companyA.id,
        }),
      );
      TicketRecord.parse(
        await asOwner("support.ticket.create", {
          subject: "Beta Ticket",
          description: "Beta unrelated issue",
          companyId: companyB.id,
        }),
      );

      const companyATickets = z.array(TicketRecord).parse(
        await asEditor("support.ticket.list", { companyId: companyA.id }),
      );
      assert.deepEqual(
        companyATickets.map((t) => t.id),
        [ticketA.id],
      );

      // Support timeline adapter across company, contact, deal + permission gate
      const supportContrib = supportWeb.recordTimeline!.find(
        (c) => c.id === "support-crm-timeline",
      )!;
      const editorClient = makeActionClient(platform, editor.principal);

      const companySupportItems = await supportContrib.load({
        actions: editorClient,
        reference: { module: "crm", type: "company", id: companyA.id },
      });
      assert.deepEqual(
        companySupportItems.map((i) => i.title),
        ["Alpha Ticket"],
      );

      const contactSupportItems = await supportContrib.load({
        actions: editorClient,
        reference: { module: "crm", type: "contact", id: contactA.id },
      });
      assert.deepEqual(
        contactSupportItems.map((i) => i.title),
        ["Alpha Ticket"],
      );

      const dealSupportItems = await supportContrib.load({
        actions: editorClient,
        reference: { module: "crm", type: "deal", id: dealA.id },
      });
      assert.deepEqual(
        dealSupportItems.map((i) => i.title),
        ["Alpha Ticket"],
      );

      // Custom record has no companyId -> returns [] without error
      const customSupportItems = await supportContrib.load({
        actions: editorClient,
        reference: {
          module: "crm",
          type: "custom-record",
          id: customRec.id,
        } as RecordReference,
      });
      assert.deepEqual(customSupportItems, []);

      // Without person:read, contact support lookup returns []
      const noPersonClient = makeActionClient(platform, {
        ...editor.principal,
        permissions: editor.principal.permissions.filter(
          (p) => p !== "person:read",
        ),
      });
      assert.deepEqual(
        await supportContrib.load({
          actions: noPersonClient,
          reference: { module: "crm", type: "contact", id: contactA.id },
        }),
        [],
      );

      // Documents: workspace space vs private space backlink ACLs
      const workspaceSpace = DocumentSpace.parse(
        await asOwner("documents.space.create", {
          name: "Shared Knowledge",
          visibility: "workspace",
        }),
      );
      const privateSpace = DocumentSpace.parse(
        await asOwner("documents.space.create", {
          name: "Executive Vault",
          visibility: "private",
        }),
      );

      const sharedDoc = DocumentRecord.parse(
        await asOwner("documents.document.create", {
          spaceId: workspaceSpace.id,
          title: "Alpha Account Plan",
          body: `See [Alpha](/crm?recordModule=crm&recordType=company&recordId=${companyA.id}) and [Sub](/crm?recordModule=crm&recordType=custom-record&recordId=${customRec.id}).`,
        }),
      );
      const privateDoc = DocumentRecord.parse(
        await asOwner("documents.document.create", {
          spaceId: privateSpace.id,
          title: "Private Risk Memo",
          body: `Risk for [Alpha](/crm?recordModule=crm&recordType=company&recordId=${companyA.id}).`,
        }),
      );
      // Unrelated doc linking companyB
      await asOwner("documents.document.create", {
        spaceId: workspaceSpace.id,
        title: "Beta Plan",
        body: `See [Beta](/crm?recordModule=crm&recordType=company&recordId=${companyB.id}).`,
      });

      const ownerBacklinks = DocumentBacklinkPage.parse(
        await asOwner("documents.backlink.list", {
          target: { module: "crm", type: "company", ids: [companyA.id] },
        }),
      );
      assert.deepEqual(
        ownerBacklinks.rows.map((r) => r.id).sort(),
        [privateDoc.id, sharedDoc.id].sort(),
      );

      const editorBacklinks = DocumentBacklinkPage.parse(
        await asEditor("documents.backlink.list", {
          target: { module: "crm", type: "company", ids: [companyA.id] },
        }),
      );
      assert.deepEqual(
        editorBacklinks.rows.map((r) => r.id),
        [sharedDoc.id],
      );

      // Foreign org gets []
      const outsiderBacklinks = DocumentBacklinkPage.parse(
        await asOutsider("documents.backlink.list", {
          target: { module: "crm", type: "company", ids: [companyA.id] },
        }),
      );
      assert.deepEqual(outsiderBacklinks.rows, []);

      // Documents WebRecordTimelineContribution adapter for company & custom-record
      const docsContrib = documentsWeb.recordTimeline!.find(
        (c) => c.id === "documents-crm-timeline",
      )!;
      const docItemsCompany = await docsContrib.load({
        actions: editorClient,
        reference: { module: "crm", type: "company", id: companyA.id },
      });
      assert.deepEqual(
        docItemsCompany.map((i) => i.title),
        ["Alpha Account Plan"],
      );
      assert.deepEqual(docItemsCompany[0]!.recordRef, {
        module: "documents",
        type: "document",
        id: sharedDoc.id,
      });

      const docItemsCustom = await docsContrib.load({
        actions: editorClient,
        reference: { module: "crm", type: "custom-record", id: customRec.id },
      });
      assert.deepEqual(
        docItemsCustom.map((i) => i.title),
        ["Alpha Account Plan"],
      );
    } finally {
      await close();
    }
  },
);
