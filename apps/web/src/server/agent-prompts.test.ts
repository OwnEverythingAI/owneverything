import { test } from "node:test";
import assert from "node:assert/strict";
import { personalAiCallableActions } from "@owneverything/core";
import { createPlatform } from "@owneverything/host/server";
import { defaultPlugins } from "./platform.ts";

/** An MCP tool name as a client sees it (ADR 0064). */
const toolName = (action: string) => action.replace(/[^A-Za-z0-9_-]/g, "_");

test("every agent prompt names tools a Personal AI Connection can call, and stays short", async () => {
  // Composition only: nothing here opens a connection.
  const platform = createPlatform(
    "postgres://unused:unused@localhost/unused",
    defaultPlugins,
  );
  try {
    const callable = new Set(
      personalAiCallableActions(platform.actions).map((a) => toolName(a.name)),
    );
    const prompts = platform.prompts.list();
    assert.deepEqual(prompts.map((p) => p.name).sort(), [
      "automations.createAutomation",
      "calendar.scheduleEvents",
      "crm.addRecords",
      "documents.writePage",
      "memory.addEntries",
      "memory.interview",
      "projects.addTasks",
      "projects.planProject",
      "support.createTickets",
      "support.writeCannedReplies",
      "workspace.createCustomModule",
      "workspace.createUiPlugin",
    ]);
    for (const prompt of prompts) {
      const bare = prompt.render("");
      const named = bare.match(/\b[a-z][A-Za-z-]*(?:_[A-Za-z]+)+\b/g) ?? [];
      // A prompt that names no tool leaves the client to guess where to start.
      assert.ok(named.length > 0, `${prompt.name} names no tool`);
      for (const tool of named)
        assert.ok(callable.has(tool), `${prompt.name} names ${tool}, which is not callable`);
      // What a tool takes belongs in the tool; a prompt only says where to start.
      assert.ok(bare.length <= 600, `${prompt.name} is ${bare.length} characters`);
      assert.match(prompt.render("  Example request  "), /Example request/);
      // A member who cannot use the prompt's own app is never offered it.
      const manifest = platform.actions.plugins.get(prompt.plugin)!;
      assert.ok(manifest.permissions.includes(prompt.permission), prompt.name);
    }
  } finally {
    await platform.close();
  }
});
