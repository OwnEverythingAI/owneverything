import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ProjectRecord, TaskRecord } from "@owneverything/contracts";
import {
  initUiPluginFolder,
  loadUiPluginFolder,
  pushUiPluginFolder,
  startUiPluginDevServer,
} from "./ui-plugin.ts";
import { createSyntheticUiPluginSession } from "../ui-plugin-synthetic.ts";
import { UI_PLUGIN_FRAME_CSP } from "../server/ui-plugins.ts";

test("initUiPluginFolder, loadUiPluginFolder, and Daily Pulse example validate cleanly", () => {
  const temp = mkdtempSync(path.join(tmpdir(), "oe-ui-plugin-cli-"));
  try {
    const scaffold = initUiPluginFolder(temp, {
      slug: "my-cockpit",
      name: 'My "Quoted" Cockpit',
    });
    assert.equal(scaffold.files.length, 4);

    const loaded = loadUiPluginFolder(temp);
    assert.equal(loaded.manifest.slug, "my-cockpit");
    assert.deepEqual(loaded.manifest.capabilities.actions, []);
    assert.ok(loaded.jsBody.includes(JSON.stringify('My "Quoted" Cockpit')));
    assert.equal(loaded.contentSha256.length, 64);
    assert.ok(loaded.byteSize > 0);

    // Path traversal outside folder is rejected.
    writeFileSync(
      path.join(temp, "plugin.json"),
      JSON.stringify({ ...loaded.manifest, entry: "../outside.js" }),
      "utf8",
    );
    assert.throws(() => loadUiPluginFolder(temp), /escapes the plugin directory/);

    // Reference Daily Pulse example validates cleanly.
    const repoRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../..",
    );
    const dailyPulse = loadUiPluginFolder(
      path.join(repoRoot, "examples/ui-plugins/daily-pulse"),
    );
    assert.equal(dailyPulse.manifest.slug, "daily-pulse");
    assert.equal(dailyPulse.manifest.capabilities.actions.length, 5);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("pushUiPluginFolder creates new plugin on 404 and pushes new revision on existing plugin", async () => {
  const temp = mkdtempSync(path.join(tmpdir(), "oe-ui-plugin-push-"));
  try {
    initUiPluginFolder(temp, { slug: "ops-board", name: "Ops Board" });
    const calls: Array<{ action: string; auth: string | null }> = [];
    let exists = false;

    const mockFetch: typeof fetch = async (_url, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        action: string;
      };
      calls.push({ action: body.action, auth: headers.get("authorization") });
      if (body.action === "workspace.uiPlugin.get") {
        if (!exists) {
          return Response.json({ error: "Not found" }, { status: 404 });
        }
        return Response.json({
          result: { id: "plug-1", slug: "ops-board" },
        });
      }
      exists = true;
      const revNum = body.action === "workspace.uiPlugin.create" ? 1 : 2;
      return Response.json({
        result: {
          id: "plug-1",
          slug: "ops-board",
          latestDraftRevision: {
            id: `rev-${revNum}`,
            revisionNumber: revNum,
            contentSha256: "a".repeat(64),
          },
        },
      });
    };

    const first = await pushUiPluginFolder(temp, {
      url: "https://hq.owneverything.cloud/",
      token: "oe_user_secret_token",
      fetchFn: mockFetch,
    });
    assert.equal(first.action, "created");
    assert.equal(first.revisionNumber, 1);
    assert.equal(first.reviewUrl, "https://hq.owneverything.cloud/ui/ops-board");

    const second = await pushUiPluginFolder(temp, {
      url: "https://hq.owneverything.cloud",
      token: "oe_user_secret_token",
      summary: "Second draft",
      fetchFn: mockFetch,
    });
    assert.equal(second.action, "revision_created");
    assert.equal(second.revisionNumber, 2);
    assert.deepEqual(
      calls.map((c) => c.action),
      [
        "workspace.uiPlugin.get",
        "workspace.uiPlugin.create",
        "workspace.uiPlugin.get",
        "workspace.uiPlugin.revision.create",
      ],
    );
    assert.ok(calls.every((c) => c.auth === "Bearer oe_user_secret_token"));

    // Plain HTTP to a non-loopback host is rejected by default.
    await assert.rejects(
      () =>
        pushUiPluginFolder(temp, {
          url: "http://remote.example.com",
          token: "oe_user_secret_token",
          fetchFn: mockFetch,
        }),
      /plain HTTP/i,
    );

    // PendingApprovalOutcome is surfaced cleanly instead of undefined fields.
    const pending = await pushUiPluginFolder(temp, {
      url: "https://hq.owneverything.cloud",
      token: "oe_user_secret_token",
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { action: string };
        if (body.action === "workspace.uiPlugin.get") {
          return Response.json({ error: "Not found" }, { status: 404 });
        }
        return Response.json({
          result: {
            status: "pending_approval",
            approvalId: "11111111-1111-4111-8111-111111111111",
          },
        });
      },
    });
    assert.equal(pending.action, "pending_approval");
    assert.equal(pending.approvalId, "11111111-1111-4111-8111-111111111111");
    assert.equal(pending.reviewUrl, "https://hq.owneverything.cloud/approvals");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("startUiPluginDevServer serves production-parity CSP, refreshes context endpoint, and executes synthetic fixtures", async () => {
  const temp = mkdtempSync(path.join(tmpdir(), "oe-ui-plugin-dev-"));
  let handle: Awaited<ReturnType<typeof startUiPluginDevServer>> | null = null;
  try {
    initUiPluginFolder(temp, { slug: "dev-board", name: "Dev Board" });
    const loaded = loadUiPluginFolder(temp);
    writeFileSync(
      path.join(temp, "plugin.json"),
      JSON.stringify(
        {
          ...loaded.manifest,
          capabilities: {
            actions: [{ action: "projects.task.list", projectIds: ["*"] }],
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    handle = await startUiPluginDevServer(temp, { port: 0 });

    const shellRes = await fetch(handle.url);
    assert.equal(shellRes.status, 200);
    assert.equal(
      shellRes.headers.get("content-security-policy"),
      `frame-src ${handle.url}/api/ui-plugins/`,
    );

    const ctxRes = await fetch(`${handle.url}/api/ui-plugins/local/context`);
    assert.equal(ctxRes.status, 200);
    const ctxBody = (await ctxRes.json()) as {
      slug: string;
      capabilities: { actions: Array<{ action: string }> };
    };
    assert.equal(ctxBody.slug, "dev-board");
    assert.equal(ctxBody.capabilities.actions.length, 1);

    const frameRes = await fetch(`${handle.url}/api/ui-plugins/local/frame`);
    assert.equal(frameRes.status, 200);
    assert.equal(
      frameRes.headers.get("content-security-policy"),
      UI_PLUGIN_FRAME_CSP,
    );

    const actionRes = await fetch(`${handle.url}/api/ui-plugins/local/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "projects.task.list", input: {} }),
    });
    assert.equal(actionRes.status, 200);
    const data = (await actionRes.json()) as { result: unknown[] };
    assert.ok(Array.isArray(data.result) && data.result.length > 0);
    for (const row of data.result) {
      TaskRecord.parse(row);
    }

    // Undeclared action rejected in synthetic preview too.
    const blockedRes = await fetch(`${handle.url}/api/ui-plugins/local/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "workspace.personalToken.list", input: {} }),
    });
    assert.equal(blockedRes.status, 403);
  } finally {
    await handle?.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

test("createSyntheticUiPluginSession validates ProjectRecord/TaskRecord contracts and enforces moduleSlugs + projectIds scope boundaries", async () => {
  const scopedProjId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const otherProjId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const session = createSyntheticUiPluginSession({
    actions: [
      { action: "workspace.customModule.record.list", moduleSlugs: ["daily-checkins"] },
      { action: "workspace.customModule.record.create", moduleSlugs: ["daily-checkins"] },
      { action: "projects.project.list", projectIds: [scopedProjId] },
      { action: "projects.task.list", projectIds: [scopedProjId] },
      { action: "projects.task.update", projectIds: [scopedProjId] },
    ],
  });
  const rows = (await session.execute("workspace.customModule.record.list", {
    moduleSlug: "daily-checkins",
  })) as unknown[];
  assert.equal(rows.length, 14);

  const projects = (await session.execute("projects.project.list", {})) as unknown[];
  assert.equal(projects.length, 1);
  const parsedProject = ProjectRecord.parse(projects[0]);
  assert.equal(parsedProject.id, scopedProjId);

  const tasks = (await session.execute("projects.task.list", {
    projectId: scopedProjId,
  })) as unknown[];
  assert.equal(tasks.length, 2);
  const parsedTask = TaskRecord.parse(tasks[0]);
  assert.equal(parsedTask.projectId, scopedProjId);

  // Scoped project check rejects other projects and unscoped list.
  await assert.rejects(
    () => session.execute("projects.task.list", { projectId: otherProjId }),
    /declared projectIds/,
  );
  await assert.rejects(
    () => session.execute("projects.task.list", {}),
    /declared projectIds/,
  );

  // Optimistic concurrency expectedVersion check on synthetic task update.
  await assert.rejects(
    () =>
      session.execute("projects.task.update", {
        id: parsedTask.id,
        expectedVersion: 99,
        status: "done",
      }),
    /version conflict/i,
  );
  const updatedTask = TaskRecord.parse(
    await session.execute("projects.task.update", {
      id: parsedTask.id,
      expectedVersion: parsedTask.version,
      status: "done",
    }),
  );
  assert.equal(updatedTask.status, "done");
  assert.equal(updatedTask.version, parsedTask.version + 1);

  await assert.rejects(
    () =>
      session.execute("workspace.customModule.record.list", {
        moduleSlug: "other-module",
      }),
    /outside this draft's declared moduleSlugs/,
  );

  await assert.rejects(
    () => session.execute("projects.task.create", { projectId: scopedProjId, title: "X" }),
    /not declared/,
  );
});
