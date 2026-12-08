import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { PLUGIN_API_VERSION, type RecordReference } from "@owneverything/contracts";
import type { ActionClient, RecordNavigation, WebModule } from "@owneverything/core/web";
import {
  buildRecordMentionAdapter,
  canonicalRecordHref,
} from "./mention-adapter.tsx";

function makeActions(permissions: readonly string[]): ActionClient {
  return {
    permissions,
    async execute() {
      return null;
    },
  };
}

function makeModule(
  name: string,
  title: string,
  permission: string,
  options: {
    recordType: string;
    recordTitle: string;
    searchCalls: string[];
    searchRows?: Array<{ id: string; title: string; description?: string }>;
    searchThrow?: boolean;
    resolveImpl?: (context: {
      readonly reference: RecordReference;
      readonly actions: ActionClient;
    }) => Promise<{
      title: string;
      status?: string;
      subtitle?: string;
    } | null>;
  },
): WebModule {
  return {
    manifest: {
      name,
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      description: title,
      entities: [],
      publishes: [],
      subscribes: [],
      actions: [],
      permissions: [permission],
    },
    title,
    description: `${title} workspace`,
    component: () => null,
    records: [
      {
        type: options.recordType,
        title: options.recordTitle,
        component: () => null,
        ...(options.resolveImpl ? { resolve: options.resolveImpl } : {}),
      },
    ],
    search: [
      {
        key: options.recordType,
        title: options.recordTitle,
        permission,
        async search({ query, limit }) {
          options.searchCalls.push(`${name}:${query}:${limit}`);
          if (options.searchThrow) {
            throw new Error(`Provider ${name} failed`);
          }
          return {
            rows: (options.searchRows ?? []).map((row) => ({
              reference: {
                module: name,
                type: options.recordType,
                id: row.id,
              },
              title: row.title,
              description: row.description ?? "",
            })),
            nextCursor: null,
          };
        },
      },
    ],
  };
}

test("canonicalRecordHref builds canonical workspace paths for documents and other records", () => {
  assert.equal(
    canonicalRecordHref({
      module: "documents",
      type: "document",
      id: "123e4567-e89b-12d3-a456-426614174000",
    }),
    "/documents?documentId=123e4567-e89b-12d3-a456-426614174000",
  );
  assert.equal(
    canonicalRecordHref({
      module: "projects",
      type: "task",
      id: "task-123",
    }),
    "/projects?recordModule=projects&recordType=task&recordId=task-123",
  );
  assert.equal(
    canonicalRecordHref({
      module: "crm",
      type: "custom-record",
      id: "rec 1&2",
    }),
    "/crm?recordModule=crm&recordType=custom-record&recordId=rec%201%262",
  );
});

test("buildRecordMentionAdapter skips documents on empty query (min(1) guard) and queries all enabled providers when non-empty", async () => {
  const searchCalls: string[] = [];
  const docId = "123e4567-e89b-12d3-a456-426614174001";
  const projects = makeModule("projects", "Projects", "project:read", {
    recordType: "task",
    recordTitle: "Issue",
    searchCalls,
    searchRows: [{ id: "task-1", title: "ENG-1 Fix auth", description: "High" }],
  });
  const crm = makeModule("crm", "CRM", "customer:read", {
    recordType: "company",
    recordTitle: "Company",
    searchCalls,
    searchRows: [{ id: "comp-1", title: "Acme Cloud" }],
  });
  const memory = makeModule("memory", "Memory", "memory:read", {
    recordType: "entry",
    recordTitle: "Knowledge entry",
    searchCalls,
    searchRows: [{ id: "mem-1", title: "Deployment checklist" }],
  });
  const documents = makeModule("documents", "Documents", "documents:read", {
    recordType: "document",
    recordTitle: "Page",
    searchCalls,
    searchRows: [{ id: docId, title: "Q4 Architecture" }],
  });

  const adapter = buildRecordMentionAdapter({
    modules: [projects, crm, memory, documents],
    enabledApps: ["projects", "crm", "memory", "documents"],
    actions: makeActions(["project:read", "customer:read", "memory:read", "documents:read"]),
    queryClient: new QueryClient(),
  });

  // Empty / whitespace query: skips documents provider, uses limit 6
  const emptyResults = await adapter.search("   ");
  assert.deepEqual(searchCalls, [
    "projects::6",
    "crm::6",
    "memory::6",
  ]);
  assert.deepEqual(
    emptyResults.map((item) => ({
      module: item.reference.module,
      title: item.title,
      moduleTitle: item.moduleTitle,
      typeTitle: item.typeTitle,
      href: item.href,
    })),
    [
      {
        module: "projects",
        title: "ENG-1 Fix auth",
        moduleTitle: "Projects",
        typeTitle: "Issue",
        href: "/projects?recordModule=projects&recordType=task&recordId=task-1",
      },
      {
        module: "crm",
        title: "Acme Cloud",
        moduleTitle: "CRM",
        typeTitle: "Company",
        href: "/crm?recordModule=crm&recordType=company&recordId=comp-1",
      },
      {
        module: "memory",
        title: "Deployment checklist",
        moduleTitle: "Memory",
        typeTitle: "Knowledge entry",
        href: "/memory?recordModule=memory&recordType=entry&recordId=mem-1",
      },
    ],
  );

  // Non-empty query: queries documents too with limit 8
  searchCalls.length = 0;
  const fullResults = await adapter.search("Arch");
  assert.deepEqual(searchCalls, [
    "projects:Arch:8",
    "crm:Arch:8",
    "memory:Arch:8",
    "documents:Arch:8",
  ]);
  assert.equal(fullResults.length, 4);
  assert.equal(
    fullResults.find((i) => i.reference.module === "documents")?.href,
    `/documents?documentId=${docId}`,
  );
});

test("buildRecordMentionAdapter isolates provider errors, respects AbortSignal, and excludes disabled apps", async () => {
  const searchCalls: string[] = [];
  const failing = makeModule("projects", "Projects", "project:read", {
    recordType: "task",
    recordTitle: "Issue",
    searchCalls,
    searchThrow: true,
  });
  const working = makeModule("crm", "CRM", "customer:read", {
    recordType: "company",
    recordTitle: "Company",
    searchCalls,
    searchRows: [{ id: "comp-1", title: "Northwind" }],
  });
  const disabled = makeModule("memory", "Memory", "memory:read", {
    recordType: "entry",
    recordTitle: "Entry",
    searchCalls,
    searchRows: [{ id: "mem-1", title: "Secret note" }],
  });

  const adapter = buildRecordMentionAdapter({
    modules: [failing, working, disabled],
    enabledApps: ["projects", "crm"],
    actions: makeActions(["project:read", "customer:read", "memory:read"]),
    queryClient: new QueryClient(),
  });

  const items = await adapter.search("north");
  assert.equal(items.length, 1);
  assert.equal(items[0]?.title, "Northwind");
  assert.equal(searchCalls.some((c) => c.startsWith("memory:")), false);

  const controller = new AbortController();
  controller.abort();
  const aborted = await adapter.search("north", controller.signal);
  assert.deepEqual(aborted, []);
});

test("buildRecordMentionAdapter resolve caches under [module, 'record-mention', type, id] for useLiveSync and prevents ACL/missing-record leakage", async () => {
  const queryClient = new QueryClient();
  let resolveCount = 0;

  const projects = makeModule("projects", "Projects", "project:read", {
    recordType: "task",
    recordTitle: "Task details",
    searchCalls: [],
    resolveImpl: async ({ reference: ref }) => {
      resolveCount += 1;
      if (ref.id === "forbidden-task") {
        throw new Error("FORBIDDEN: Not a project member");
      }
      if (ref.id === "missing-task") {
        return null;
      }
      return {
        title: `ENG-${resolveCount} Release cutover`,
        status: resolveCount === 1 ? "In progress" : "Done",
        subtitle: "high",
      };
    },
  });

  const crmDisabled = makeModule("crm", "CRM", "customer:read", {
    recordType: "company",
    recordTitle: "Company details",
    searchCalls: [],
    resolveImpl: async () => ({ title: "Hidden Company" }),
  });

  const adapter = buildRecordMentionAdapter({
    modules: [projects, crmDisabled],
    enabledApps: ["projects"],
    actions: makeActions(["project:read", "customer:read"]),
    queryClient,
  });

  // Successful resolve populates [module, "record-mention", type, id]
  const first = await adapter.resolve!({
    module: "projects",
    type: "task",
    id: "task-1",
  });
  assert.deepEqual(first, {
    reference: { module: "projects", type: "task", id: "task-1" },
    title: "ENG-1 Release cutover",
    status: "In progress",
    subtitle: "high",
    moduleTitle: "Projects",
    typeTitle: "Task details",
    href: "/projects?recordModule=projects&recordType=task&recordId=task-1",
  });

  const queryKey = ["projects", "record-mention", "task", "task-1"] as const;
  const cachedState = queryClient.getQueryState(queryKey);
  assert.ok(cachedState);
  assert.equal(cachedState.isInvalidated, false);

  // useLiveSync invalidates using query.queryKey[0] === hint.module
  await queryClient.invalidateQueries({
    predicate: (query) => query.queryKey[0] === "projects",
  });
  assert.equal(queryClient.getQueryState(queryKey)?.isInvalidated, true);

  const second = await adapter.resolve!({
    module: "projects",
    type: "task",
    id: "task-1",
  });
  assert.equal(second?.status, "Done");

  // ACL / missing-record / disabled-module safety: returns null without leaking data
  assert.equal(
    await adapter.resolve!({
      module: "projects",
      type: "task",
      id: "forbidden-task",
    }),
    null,
  );
  assert.equal(
    await adapter.resolve!({
      module: "projects",
      type: "task",
      id: "missing-task",
    }),
    null,
  );
  assert.equal(
    await adapter.resolve!({
      module: "crm",
      type: "company",
      id: "comp-1",
    }),
    null,
  );

  // Unauthenticated safety
  const anonAdapter = buildRecordMentionAdapter({
    modules: [projects],
    enabledApps: ["projects"],
    actions: undefined,
    queryClient: new QueryClient(),
  });
  assert.equal(
    await anonAdapter.resolve!({
      module: "projects",
      type: "task",
      id: "task-1",
    }),
    null,
  );
});

test("buildRecordMentionAdapter open routes between Side-Peek Drawer and full-page record view", () => {
  const opened: string[] = [];
  const fullOpened: string[] = [];
  const records: RecordNavigation = {
    revision: 0,
    open(ref) {
      opened.push(`${ref.module}:${ref.type}:${ref.id}`);
    },
    close() {},
    openFullPage(ref) {
      fullOpened.push(`${ref.module}:${ref.type}:${ref.id}`);
    },
  };

  const adapter = buildRecordMentionAdapter({
    modules: [],
    queryClient: new QueryClient(),
    records,
  });

  const ref = { module: "projects", type: "task", id: "task-99" };
  adapter.open(ref);
  adapter.open(ref, { fullPage: false });
  adapter.open(ref, { fullPage: true });

  assert.deepEqual(opened, ["projects:task:task-99", "projects:task:task-99"]);
  assert.deepEqual(fullOpened, ["projects:task:task-99"]);
});
