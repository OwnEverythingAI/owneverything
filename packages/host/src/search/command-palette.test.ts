import assert from "node:assert/strict";
import { test } from "node:test";
import { PLUGIN_API_VERSION } from "@owneverything/contracts";
import type { WebCommandContext, WebModule } from "@owneverything/core/web";
import {
  buildPaletteCommands,
  filterPaletteCommands,
  supportsFullPageRecord,
} from "./command-palette.ts";

function makeModule(
  name: string,
  overrides: Partial<WebModule> = {},
): WebModule {
  return {
    manifest: {
      name,
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      description: `${name} module`,
      entities: [],
      publishes: [],
      subscribes: [],
      actions: [],
      permissions: [`${name}:read`, `${name}:write`],
    },
    title: name[0]!.toUpperCase() + name.slice(1),
    description: `${name} workspace`,
    component: () => null,
    ...overrides,
  };
}

test("supportsFullPageRecord checks contribution existence and fullPage flag", () => {
  const modules: WebModule[] = [
    makeModule("projects", {
      records: [
        { type: "task", title: "Task", component: () => null },
        {
          type: "project",
          title: "Project",
          component: () => null,
          fullPage: true,
        },
        {
          type: "ephemeral",
          title: "Ephemeral",
          component: () => null,
          fullPage: false,
        },
      ],
    }),
  ];

  assert.equal(
    supportsFullPageRecord(modules, { module: "projects", type: "task", id: "1" }),
    true,
  );
  assert.equal(
    supportsFullPageRecord(modules, { module: "projects", type: "project", id: "2" }),
    true,
  );
  assert.equal(
    supportsFullPageRecord(modules, { module: "projects", type: "ephemeral", id: "3" }),
    false,
  );
  assert.equal(
    supportsFullPageRecord(modules, { module: "projects", type: "unknown", id: "4" }),
    false,
  );
  assert.equal(
    supportsFullPageRecord(modules, { module: "missing", type: "task", id: "5" }),
    false,
  );
});

test("buildPaletteCommands aggregates navigation, permission-gated module commands, and contextual full-page action", async () => {
  let ranCreate = false;
  let navigatedTo = "";
  let openedFullPageId = "";

  const modules: WebModule[] = [
    makeModule("projects", {
      viewLabel: "Projects & tasks",
      records: [
        { type: "task", title: "Task", component: () => null },
        {
          type: "preview",
          title: "Preview",
          component: () => null,
          fullPage: false,
        },
      ],
      commands: [
        {
          id: "create-task",
          title: "Create task",
          section: "create",
          keywords: "issue todo",
          shortcut: "C",
          permission: "projects:write",
          run: () => {
            ranCreate = true;
          },
        },
        {
          id: "list-tasks",
          title: "Browse tasks",
          section: "action",
          run: () => {},
        },
      ],
    }),
    makeModule("documents", {
      viewLabel: "Docs",
    }),
  ];

  const context: WebCommandContext = {
    actions: {
      permissions: ["projects:read"],
      execute: async () => ({}),
    },
    records: {
      open: () => {},
      openFullPage: (ref) => {
        openedFullPageId = ref.id;
      },
      close: () => {},
      revision: 0,
    },
    navigate: (to) => {
      navigatedTo = to;
    },
  };

  // Without write permission and without open record
  const readOnlyCommands = buildPaletteCommands({
    modules,
    permissions: ["projects:read"],
  });
  assert.deepEqual(
    readOnlyCommands.map((c) => c.id),
    ["projects:list-tasks", "nav:overview", "nav:projects", "nav:documents"],
  );

  // With write permission and full-page-capable open record
  const fullCommands = buildPaletteCommands({
    modules,
    permissions: ["projects:read", "projects:write"],
    openRecordReference: { module: "projects", type: "task", id: "task-42" },
  });
  assert.deepEqual(
    fullCommands.map((c) => c.id),
    [
      "host:open-current-record-full-page",
      "projects:create-task",
      "projects:list-tasks",
      "nav:overview",
      "nav:projects",
      "nav:documents",
    ],
  );

  // Contextual command is omitted when fullPage is false
  const panelOnlyCommands = buildPaletteCommands({
    modules,
    permissions: ["projects:read"],
    openRecordReference: { module: "projects", type: "preview", id: "prev-1" },
  });
  assert.equal(
    panelOnlyCommands.some((c) => c.id === "host:open-current-record-full-page"),
    false,
  );

  // A single-key shortcut belongs to its own application's pages and to pages
  // outside any application; elsewhere the command stays, without the key.
  const shortcutOn = (activeModule?: string) =>
    buildPaletteCommands({
      modules,
      permissions: ["projects:write"],
      activeModule,
    }).find((c) => c.id === "projects:create-task")!.shortcut;
  assert.equal(shortcutOn(), "C");
  assert.equal(shortcutOn("projects"), "C");
  assert.equal(shortcutOn("documents"), undefined);

  await fullCommands.find((c) => c.id === "host:open-current-record-full-page")!.run(context);
  assert.equal(openedFullPageId, "task-42");

  await fullCommands.find((c) => c.id === "projects:create-task")!.run(context);
  assert.equal(ranCreate, true);

  await fullCommands.find((c) => c.id === "nav:documents")!.run(context);
  assert.equal(navigatedTo, "/documents");
});

test("filterPaletteCommands matches case-insensitively across title, keywords, and section", () => {
  const modules: WebModule[] = [
    makeModule("projects", {
      description: "Track delivery milestones",
      viewLabel: "Board & list",
      commands: [
        {
          id: "create-task",
          title: "New Task",
          section: "create",
          keywords: "issue backlog",
          run: () => {},
        },
      ],
    }),
    makeModule("documents", {
      description: "Collaborative docs",
      viewLabel: "Library",
    }),
  ];

  const commands = buildPaletteCommands({
    modules,
    permissions: [],
  });

  assert.equal(filterPaletteCommands(commands, "   ").length, commands.length);
  assert.deepEqual(
    filterPaletteCommands(commands, "BACKLOG create").map((c) => c.id),
    ["projects:create-task"],
  );
  assert.deepEqual(
    filterPaletteCommands(commands, "navigation doc").map((c) => c.id),
    ["nav:documents"],
  );
  assert.deepEqual(
    filterPaletteCommands(commands, "milestones").map((c) => c.id),
    ["nav:projects"],
  );
  assert.deepEqual(filterPaletteCommands(commands, "nonexistent-token"), []);
});
