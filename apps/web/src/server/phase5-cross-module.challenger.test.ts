import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// tsx falls back to classic JSX transform for files outside apps/web's package root.
(globalThis as { React?: typeof React }).React ??= React;
import {
  CompanyRecord,
  CrmEnrichmentJob,
  DocumentBacklinkPage,
  DocumentRecord,
  DocumentSpace,
  MemoryEntry,
  ProjectRecord,
  TaskRecord,
  TaskSearchResult,
} from "@owneverything/contracts";
import { setManagedAgentAccess, type Principal } from "@owneverything/core";
import type { ActionClient } from "@owneverything/core/web";
import {
  call,
  createMember,
  createTestPlatform,
  enableApps,
  expectActionError,
  skipWithoutDatabase,
  type Platform,
  type TestPlatform,
} from "@owneverything/testing";
import { webModule as crmWeb } from "@owneverything/mod-crm/web";
import { webModule as documentsWeb } from "@owneverything/mod-documents/web";
import { webModule as memoryWeb } from "@owneverything/mod-memory/web";
import { webModule as projectsWeb } from "@owneverything/mod-projects/web";
import { buildEmbedRenderer } from "../../../../packages/host/src/embeds/embed-renderer.tsx";
import { buildRecordMentionAdapter } from "../../../../packages/host/src/records/mention-adapter.tsx";
import { defaultPlugins } from "./platform.ts";
import { rolePermissions } from "./role-permissions.ts";

const enabledModules = [projectsWeb, documentsWeb, crmWeb, memoryWeb];

const { skip } = skipWithoutDatabase();
let t: TestPlatform;

before(async () => {
  if (skip) return;
  t = await createTestPlatform({
    plugins: defaultPlugins,
    enableApps: ["documents", "projects", "crm", "memory", "agents"],
  });
});

after(async () => {
  await t?.close();
});

function actionClientFor(platform: Platform, principal: Principal): ActionClient {
  return {
    permissions: principal.permissions,
    execute: (action, input, key) =>
      platform.runtime.execute(action, input, principal, key ?? randomUUID()),
  };
}

function makeTestQueryClient(): Parameters<
  typeof buildRecordMentionAdapter
>[0]["queryClient"] {
  return {
    fetchQuery: (opts: { queryFn: () => Promise<unknown> }) => opts.queryFn(),
  } as unknown as Parameters<typeof buildRecordMentionAdapter>[0]["queryClient"];
}

test(
  "real Postgres multi-user ACL & cross-module leakage: private documents, scoped managed agents, cross-org isolation, and embed permission fallbacks",
  { skip },
  async () => {
    const orgId = t.organizationId;
    const otherOrgId = randomUUID();
    await enableApps(t.platform, otherOrgId, [
      "documents",
      "projects",
      "crm",
      "memory",
    ]);

    const userA = await createMember(t.platform, orgId, "owner", {
      name: "Alice Owner",
      rolePermissions,
    });
    const userB = await createMember(t.platform, orgId, "editor", {
      name: "Bob Editor",
      rolePermissions,
    });
    const outsider = await createMember(t.platform, otherOrgId, "owner", {
      name: "Eve Outsider",
      rolePermissions,
    });

    const asA = call(t.platform, userA.principal);
    const asB = call(t.platform, userB.principal);
    const asOutsider = call(t.platform, outsider.principal);

    // 1. User A creates a PRIVATE space & secret document + workspace space & shared document
    const privateSpace = DocumentSpace.parse(
      await asA("documents.space.create", {
        name: "Executive Private",
        visibility: "private",
      }),
    );
    const secretDoc = DocumentRecord.parse(
      await asA("documents.document.create", {
        spaceId: privateSpace.id,
        title: "Top Secret Acquisition Plan",
        body: "Confidential target valuation $999M.",
      }),
    );

    const sharedSpace = DocumentSpace.parse(
      await asA("documents.space.create", {
        name: "Shared Engineering",
        visibility: "workspace",
      }),
    );
    const sharedDoc = DocumentRecord.parse(
      await asA("documents.document.create", {
        spaceId: sharedSpace.id,
        title: "Shared Engineering Spec",
        body: "Public internal spec.",
      }),
    );

    // 2. User A creates two Projects (p1, p2) + tasks, CRM company, and Memory entry
    const p1 = ProjectRecord.parse(
      await asA("projects.project.create", { name: "Granted Project" }),
    );
    const p2 = ProjectRecord.parse(
      await asA("projects.project.create", { name: "Restricted Project" }),
    );
    const t1 = TaskRecord.parse(
      await asA("projects.task.create", {
        projectId: p1.id,
        title: "Visible P1 Task",
      }),
    );
    const t2 = TaskRecord.parse(
      await asA("projects.task.create", {
        projectId: p2.id,
        title: "Restricted P2 Secret Task",
      }),
    );
    const company = CompanyRecord.parse(
      await asA("crm.company.create", {
        name: "Acme Enterprise",
        domain: "acme.example",
      }),
    );
    const memEntry = MemoryEntry.parse(
      await asA("memory.entry.create", {
        kind: "decision",
        title: "Org1 Architecture Decision",
        body: "Use Postgres outbox everywhere.",
        scopeKind: "workspace",
        scopeId: null,
        scopeLabel: null,
      }),
    );

    // User A creates another private doc linking to t1 (to verify backlink ACL)
    await asA("documents.document.create", {
      spaceId: privateSpace.id,
      title: "Secret Private Linker",
      body: `Linked to [${t1.identifier}](/projects?recordModule=projects&recordType=task&recordId=${t1.id})`,
    });

    const apps = ["documents", "projects", "crm", "memory"];

    // 3. User B (same org, NO grant on privateSpace) probes private document via resolve(), search(), get(), and backlink.list
    await expectActionError(
      asB("documents.document.get", { id: secretDoc.id }),
      "NOT_FOUND",
    );

    const bAdapter = buildRecordMentionAdapter({
      modules: enabledModules,
      enabledApps: apps,
      actions: actionClientFor(t.platform, userB.principal),
      queryClient: makeTestQueryClient(),
    });

    // Mention resolve on private doc MUST return null and leak nothing
    assert.equal(
      await bAdapter.resolve!({
        module: "documents",
        type: "document",
        id: secretDoc.id,
      }),
      null,
    );
    // Mention resolve on shared doc succeeds
    const bSharedResolved = await bAdapter.resolve!({
      module: "documents",
      type: "document",
      id: sharedDoc.id,
    });
    assert.equal(bSharedResolved?.title, "Shared Engineering Spec");

    // Mention search by User B for "Top Secret Acquisition" returns zero results
    const bSearchSecret = await bAdapter.search("Top Secret Acquisition");
    assert.equal(
      bSearchSecret.some((item) => item.reference.id === secretDoc.id),
      false,
    );

    // Backlinks from User B on t1 MUST NOT leak User A's private document
    const bBacklinks = DocumentBacklinkPage.parse(
      await asB("documents.backlink.list", {
        target: { module: "projects", type: "task", ids: [t1.id] },
        limit: 20,
      }),
    );
    assert.equal(bBacklinks.rows.length, 0);

    // 4. Managed agent granted ONLY p1 and sharedSpace MUST NOT resolve p2, t2, secretDoc, or CRM
    const agentId = randomUUID();
    await t.platform.db.transaction((tx) =>
      setManagedAgentAccess(
        { ...userA.principal, tx },
        {
          agentId,
          ownerUserId: userA.userId,
          enabled: true,
          projectIds: [p1.id],
          channelIds: [],
          documentSpaceIds: [sharedSpace.id],
        },
      ),
    );
    const agentPrincipal: Principal = {
      organizationId: orgId,
      actor: { kind: "agent", id: agentId },
      permissions: userB.principal.permissions,
      managedAgent: true,
    };
    const asAgent = call(t.platform, agentPrincipal);

    await expectActionError(
      asAgent("projects.project.get", { id: p2.id }),
      "FORBIDDEN",
    );
    await expectActionError(
      asAgent("projects.task.get", { id: t2.id }),
      "FORBIDDEN",
    );
    await expectActionError(
      asAgent("projects.task.resolve", { identifier: t2.identifier }),
      "FORBIDDEN",
    );
    await expectActionError(
      asAgent("documents.document.get", { id: secretDoc.id }),
      "FORBIDDEN",
    );

    const agentAdapter = buildRecordMentionAdapter({
      modules: enabledModules,
      enabledApps: apps,
      actions: actionClientFor(t.platform, agentPrincipal),
      queryClient: makeTestQueryClient(),
    });
    assert.equal(
      await agentAdapter.resolve!({
        module: "projects",
        type: "task",
        id: t2.id,
      }),
      null,
    );
    assert.equal(
      await agentAdapter.resolve!({
        module: "projects",
        type: "task",
        id: t2.identifier,
      }),
      null,
    );
    assert.equal(
      await agentAdapter.resolve!({
        module: "projects",
        type: "project",
        id: p2.id,
      }),
      null,
    );
    assert.equal(
      await agentAdapter.resolve!({
        module: "documents",
        type: "document",
        id: secretDoc.id,
      }),
      null,
    );
    // Granted p1 / t1 / sharedDoc resolves cleanly
    assert.equal(
      (
        await agentAdapter.resolve!({
          module: "projects",
          type: "task",
          id: t1.id,
        })
      )?.title,
      `${t1.identifier} Visible P1 Task`,
    );

    // 5. Cross-org Outsider (Org 2) MUST NEVER resolve or read any Org 1 records across all modules
    await expectActionError(
      asOutsider("documents.document.get", { id: sharedDoc.id }),
      "NOT_FOUND",
    );
    await expectActionError(
      asOutsider("memory.entry.get", { id: memEntry.id }),
      "NOT_FOUND",
    );

    const outsiderAdapter = buildRecordMentionAdapter({
      modules: enabledModules,
      enabledApps: apps,
      actions: actionClientFor(t.platform, outsider.principal),
      queryClient: makeTestQueryClient(),
    });
    for (const ref of [
      { module: "documents", type: "document", id: sharedDoc.id },
      { module: "documents", type: "document", id: secretDoc.id },
      { module: "projects", type: "task", id: t1.id },
      { module: "projects", type: "task", id: t1.identifier },
      { module: "projects", type: "project", id: p1.id },
      { module: "crm", type: "company", id: company.id },
      { module: "memory", type: "entry", id: memEntry.id },
    ] as const) {
      assert.equal(
        await outsiderAdapter.resolve!(ref),
        null,
        `Outsider MUST NOT resolve ${ref.module}/${ref.type}/${ref.id}`,
      );
    }

    const outsiderSearch = await outsiderAdapter.search("Acme");
    assert.equal(
      outsiderSearch.some((item) => item.reference.id === company.id),
      false,
    );

    // 6. EmbedRenderer graceful fallback when module disabled or permission missing
    const noPermActions = actionClientFor(t.platform, {
      ...userB.principal,
      permissions: ["documents:read"],
    });
    const restrictedEmbeds = buildEmbedRenderer({
      modules: enabledModules,
      enabledApps: ["documents", "projects"],
      actions: noPermActions,
    });
    const disabledCrmHtml = renderToStaticMarkup(
      restrictedEmbeds.render({
        module: "crm",
        viewKey: "records",
        config: { entity: "company" },
      }),
    );
    assert.match(disabledCrmHtml, /not enabled in this workspace/i);

    const forbiddenProjectsHtml = renderToStaticMarkup(
      restrictedEmbeds.render({
        module: "projects",
        viewKey: "issues",
        config: { layout: "list", limit: 10 },
      }),
    );
    assert.match(forbiddenProjectsHtml, /do not have permission/i);
  },
);

test(
  "3 workflows server boundaries: CreateMemoryEntry workspace scopeId validation, projects.task.create references persistence, and crm.enrichment.request ACL/SSRF",
  { skip },
  async () => {
    const orgId = t.organizationId;
    const owner = await createMember(t.platform, orgId, "owner", {
      name: "Workflow Owner",
      rolePermissions,
    });
    const editor = await createMember(t.platform, orgId, "editor", {
      name: "Workflow Editor",
      rolePermissions,
    });
    const viewer = await createMember(t.platform, orgId, "viewer", {
      name: "Workflow Viewer",
      rolePermissions,
    });

    const asOwner = call(t.platform, owner.principal);
    const asEditor = call(t.platform, editor.principal);
    const asViewer = call(t.platform, viewer.principal);

    // 1. CreateMemoryEntry: workspace + scopeId: null succeeds; non-null rejected; bounds & viewer ACL
    const createdMem = MemoryEntry.parse(
      await asEditor("memory.entry.create", {
        kind: "decision",
        title: "Workspace-wide SLA policy",
        body: "Respond within 4 business hours.",
        scopeKind: "workspace",
        scopeId: null,
        scopeLabel: null,
        tags: ["sla", "support"],
        sourceKind: "manual",
        sourceRef: `/documents?documentId=${randomUUID()}`,
        changeNote: "Promoted from document: SLA Policy",
      }),
    );
    assert.equal(createdMem.scopeKind, "workspace");
    assert.equal(createdMem.scopeId, null);

    await expectActionError(
      asEditor("memory.entry.create", {
        kind: "fact",
        title: "Invalid workspace scopeId",
        body: "Should fail",
        scopeKind: "workspace",
        scopeId: randomUUID(),
      }),
      "INVALID_INPUT",
      /cannot specify a scopeId/i,
    );

    await assert.rejects(
      asEditor("memory.entry.create", {
        kind: "fact",
        title: "   ",
        body: "Body",
        scopeKind: "workspace",
        scopeId: null,
      }),
    );

    await assert.rejects(
      asEditor("memory.entry.create", {
        kind: "fact",
        title: "Too long body",
        body: "x".repeat(20_001),
        scopeKind: "workspace",
        scopeId: null,
      }),
    );

    await expectActionError(
      asViewer("memory.entry.create", {
        kind: "fact",
        title: "Viewer blocked",
        body: "Should fail",
        scopeKind: "workspace",
        scopeId: null,
      }),
      "FORBIDDEN",
    );

    // 2. projects.task.create persists document link references and supports reference filtering
    const privateSpace = DocumentSpace.parse(
      await asOwner("documents.space.create", {
        name: "Owner Only",
        visibility: "private",
      }),
    );
    const privateDoc = DocumentRecord.parse(
      await asOwner("documents.document.create", {
        spaceId: privateSpace.id,
        title: "Private Doc For Task Ref",
        body: "- [ ] Follow up task",
      }),
    );
    const project = ProjectRecord.parse(
      await asOwner("projects.project.create", { name: "Ref Project" }),
    );
    const docRef = {
      module: "documents",
      type: "document",
      id: privateDoc.id,
    } as const;
    const task = TaskRecord.parse(
      await asOwner("projects.task.create", {
        projectId: project.id,
        title: "Follow up task",
        references: [docRef],
      }),
    );
    assert.deepEqual(task.references, [docRef]);

    const searched = TaskSearchResult.parse(
      await asEditor("projects.task.search", {
        today: "2026-12-08",
        projectId: project.id,
        reference: docRef,
      }),
    );
    assert.equal(searched.rows.length, 1);
    assert.equal(searched.rows[0]?.id, task.id);

    // Even though editor can see the task & opaque reference UUID, resolving the private doc yields null
    const editorAdapter = buildRecordMentionAdapter({
      modules: enabledModules,
      enabledApps: ["documents", "projects"],
      actions: actionClientFor(t.platform, editor.principal),
      queryClient: makeTestQueryClient(),
    });
    assert.equal(await editorAdapter.resolve!(docRef), null);

    // 3. crm.enrichment.request ACL & domain / SSRF validation
    const compNoDomain = CompanyRecord.parse(
      await asEditor("crm.company.create", { name: "No Domain Corp" }),
    );
    const compWithDomain = CompanyRecord.parse(
      await asEditor("crm.company.create", {
        name: "Example Corp",
        domain: "example.com",
      }),
    );

    // Viewer lacks customer:write
    await expectActionError(
      asViewer("crm.enrichment.request", {
        targetKind: "company",
        targetId: compWithDomain.id,
      }),
      "FORBIDDEN",
    );

    // Missing domain without override -> INVALID_INPUT (treated as skipped by EnrichConfirmDialog)
    await expectActionError(
      asEditor("crm.enrichment.request", {
        targetKind: "company",
        targetId: compNoDomain.id,
      }),
      "INVALID_INPUT",
      /domain or email/i,
    );

    // SSRF / loopback / private IP / invalid domains rejected (either at Zod schema or handler)
    for (const badDomain of [
      "127.0.0.1",
      "localhost",
      "169.254.169.254",
      "10.0.0.1",
      "not a domain!",
      "http://example.com",
    ]) {
      await assert.rejects(
        asEditor("crm.enrichment.request", {
          targetKind: "company",
          targetId: compNoDomain.id,
          domain: badDomain,
        }),
      );
    }

    // Valid enrichment request succeeds and deduplicates active pending job
    const job1 = CrmEnrichmentJob.parse(
      await asEditor("crm.enrichment.request", {
        targetKind: "company",
        targetId: compWithDomain.id,
      }),
    );
    assert.equal(job1.status, "pending");
    assert.equal(job1.domain, "example.com");

    const job2 = CrmEnrichmentJob.parse(
      await asEditor("crm.enrichment.request", {
        targetKind: "company",
        targetId: compWithDomain.id,
      }),
    );
    assert.equal(job2.id, job1.id);
  },
);
