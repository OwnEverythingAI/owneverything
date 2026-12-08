import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.use({ actionTimeout: 10_000 });

test.beforeEach(async () => {
  await resetAuthTestState(["support"]);
});

async function login(page: Page, email = fixture.editorEmail) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Current work" }),
  ).toBeVisible();
}

async function action(page: Page, name: string, input: unknown) {
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: { action: name, input, idempotencyKey: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).result;
}

async function setTheme(page: Page, scheme: "light" | "dark") {
  await page.emulateMedia({ colorScheme: scheme });
  const expectedBg =
    scheme === "dark" ? "rgb(24, 25, 28)" : "rgb(255, 255, 255)";
  await expect(page.locator("body")).toHaveCSS("background-color", expectedBg);
}

async function assertNoHorizontalOverflow(page: Page) {
  const fits = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );
  expect(fits).toBe(true);
}

test("Cmd+K Command Palette navigates via ArrowDown/Enter, searches records, and preserves Cmd+Shift+K", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page);
  const prefix = `Palette ${randomUUID().slice(0, 8)}`;
  const project = await action(page, "projects.project.create", {
    name: `${prefix} project`,
  });
  const task = await action(page, "projects.task.create", {
    projectId: project.id,
    title: `${prefix} task`,
  });

  // Cmd+K opens Command Palette and ArrowDown/Enter runs navigation command
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog", {
    name: "Search workspace",
    exact: true,
  });
  await expect(palette).toBeVisible();
  const input = palette.getByLabel("Search workspace records", { exact: true });
  await expect(input).toBeFocused();
  await expect(
    palette.getByRole("region", {
      name: "Quick actions & navigation",
      exact: true,
    }),
  ).toBeVisible();

  await input.fill("Go to");
  await page.keyboard.press("ArrowDown");
  const activeCommand = palette.locator(".workspace-search-command.is-active");
  await expect(activeCommand).toContainText("Go to Projects");
  await page.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);
  await expect(page).toHaveURL(/\/projects/);

  // Cmd+Shift+K still opens the palette and ArrowDown/Enter opens a searched record
  await page.keyboard.press("ControlOrMeta+Shift+k");
  await expect(palette).toBeVisible();
  await input.fill(`${prefix} task`);
  const tasksGroup = palette.getByRole("region", {
    name: "Tasks results",
    exact: true,
  });
  await expect(
    tasksGroup.getByText(`${prefix} task`, { exact: true }),
  ).toBeVisible();

  // First item is active by default; pressing Enter opens the Task side-peek drawer
  await page.keyboard.press("Enter");
  const drawer = page.getByRole("dialog", {
    name: "Task details",
    exact: true,
  });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByLabel("Task title", { exact: true })).toHaveValue(
    task.title,
  );
  expect(errors).toEqual([]);
});

test("non-blocking Side-Peek Drawer keeps background interactive, opens full-page route, and /projects/unknown returns 404", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page);
  const prefix = `Peek ${randomUUID().slice(0, 8)}`;
  const project = await action(page, "projects.project.create", {
    name: `${prefix} project`,
  });
  const task1 = await action(page, "projects.task.create", {
    projectId: project.id,
    title: `${prefix} alpha`,
  });
  const task2 = await action(page, "projects.task.create", {
    projectId: project.id,
    title: `${prefix} beta`,
    parentId: task1.id,
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/projects?projectId=${project.id}`);
  await page.getByRole("button", { name: "List", exact: true }).click();
  await page.getByLabel("Search tasks").fill(prefix);

  // Click first task -> opens non-blocking side-peek drawer
  await page.getByRole("button", { name: task1.title, exact: true }).click();
  const drawer = page.getByRole("dialog", {
    name: "Task details",
    exact: true,
  });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByLabel("Task title", { exact: true })).toHaveValue(
    task1.title,
  );

  // Body overflow must remain unlocked in non-blocking peek mode
  const bodyOverflow = await page.evaluate(
    () => document.body.style.overflow,
  );
  expect(bodyOverflow).not.toBe("hidden");

  // Click second task directly in the exposed left side of the background list WITHOUT closing drawer first
  await page
    .getByRole("button", { name: task2.title, exact: true })
    .click({ position: { x: 80, y: 12 } });
  await expect(drawer.getByLabel("Task title", { exact: true })).toHaveValue(
    task2.title,
  );
  await expect(page).toHaveURL(new RegExp(`recordId=${task2.id}`));

  // Click Open full page -> navigates to /$module/$recordType/$recordId and survives reload
  await drawer.getByRole("button", { name: "Open full page", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/task/${task2.id}$`));
  await expect(drawer).toHaveCount(0);
  await expect(
    page.getByRole("navigation", { name: "Breadcrumb", exact: true }),
  ).toContainText("Projects");
  await expect(page.getByLabel("Task title", { exact: true })).toHaveValue(
    task2.title,
  );

  await page.reload();
  await expect(page).toHaveURL(new RegExp(`/projects/task/${task2.id}$`));
  await expect(page.getByLabel("Task title", { exact: true })).toHaveValue(
    task2.title,
  );

  // Linked record peek over full-page works without false draft discard blocker
  const prompts: string[] = [];
  const onDialog = async (dialog: import("@playwright/test").Dialog) => {
    prompts.push(dialog.message());
    await dialog.dismiss();
  };
  page.on("dialog", onDialog);
  await page.getByLabel("Task title", { exact: true }).fill("Unsaved full-page edit");
  await page
    .locator(".task-relations .record-related-link")
    .filter({ hasText: task1.title })
    .click();
  await expect(drawer).toBeVisible();
  await expect(drawer.getByLabel("Task title", { exact: true })).toHaveValue(
    task1.title,
  );
  await drawer.getByRole("button", { name: "Close record panel", exact: true }).click();
  await expect(drawer).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/projects/task/${task2.id}$`));
  await expect(page.getByLabel("Task title", { exact: true })).toHaveValue(
    "Unsaved full-page edit",
  );
  expect(prompts).toEqual([]);
  page.off("dialog", onDialog);

  // Save draft so leaving full-page route is clean, then verify 404 on /projects/unknown
  await page.getByLabel("Task title", { exact: true }).fill(task2.title);
  await page.getByRole("button", { name: "Save task", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Task saved.");

  // Two-segment unknown paths still return HTTP 404
  const notFoundResp = await page.goto("/projects/unknown");
  expect(notFoundResp?.status()).toBe(404);
  await expect(
    page.getByRole("heading", { name: "Page not found" }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test("SSE live sync invalidates WorkspacePulse on MCP mutation and closes/reconnects on tab visibility change", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.addInitScript(`
    (() => {
      const NativeEventSource = window.EventSource;
      const tracker = { opened: 0, closed: 0, active: 0 };
      window.__sseTracker = tracker;

      function TrackedEventSource(url, init) {
        const instance = new NativeEventSource(url, init);
        const tracked = String(url).includes("/api/events");
        let alreadyClosed = false;
        if (tracked) {
          tracker.opened += 1;
          tracker.active += 1;
          const nativeClose = instance.close.bind(instance);
          instance.close = function () {
            if (!alreadyClosed) {
              alreadyClosed = true;
              tracker.closed += 1;
              tracker.active = Math.max(0, tracker.active - 1);
            }
            return nativeClose();
          };
        }
        return instance;
      }
      TrackedEventSource.prototype = NativeEventSource.prototype;
      window.EventSource = TrackedEventSource;

      let visibilityOverride = null;
      const protoDesc = Object.getOwnPropertyDescriptor(
        Document.prototype,
        "visibilityState",
      );
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get() {
          if (visibilityOverride) return visibilityOverride;
          return protoDesc && protoDesc.get ? protoDesc.get.call(this) : "visible";
        },
      });
      window.__setVisibility = (state) => {
        visibilityOverride = state;
        document.dispatchEvent(new Event("visibilitychange"));
      };
    })();
  `);

  await login(page, fixture.ownerEmail);

  const members = (await action(page, "workspace.member.list", {
    limit: 100,
  })) as { id: string; name: string }[];
  const ownerId = members.find((m) => m.name === "Browser owner")?.id;
  expect(ownerId).toBeTruthy();

  const suffix = randomUUID().slice(0, 8);
  const agentId = `agent:sse-${suffix}`;
  await action(page, "workspace.agent.register", {
    agentId,
    name: `SSE Agent ${suffix}`,
    description: "Tests live SSE invalidation",
    responsibleUserId: ownerId,
  });
  const issued = (await action(page, "workspace.agentCredential.issue", {
    agentId,
    permissions: ["memory:read", "memory:write"],
  })) as { secret: string };

  const memoryCard = page.locator(".workspace-pulse-card", {
    hasText: "Shared memory",
  });
  await expect(memoryCard).toBeVisible();
  await expect(memoryCard.locator(".workspace-pulse-value")).not.toHaveText(
    "—",
  );
  const initialCount = Number(
    await memoryCard.locator(".workspace-pulse-value").innerText(),
  );
  expect(Number.isFinite(initialCount)).toBe(true);

  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __sseTracker?: { opened: number; active: number };
            }
          ).__sseTracker?.active ?? 0,
      ),
    )
    .toBe(1);

  const endpoint = new URL("/api/mcp", fixture.origin);
  const client = new Client({ name: "sse-e2e", version: "0.5.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { authorization: `Bearer ${issued.secret}` } },
  });
  await client.connect(transport);
  try {
    // 1. Live mutation while tab is visible invalidates WorkspacePulse automatically
    const res1 = await client.callTool({
      name: "memory.entry.create",
      arguments: {
        retryKey: `sse-1-${suffix}`,
        input: {
          kind: "fact",
          title: `Live SSE Fact 1 ${suffix}`,
          body: "SSE invalidation updates WorkspacePulse without manual refresh.",
          scopeKind: "workspace",
        },
      },
    });
    expect(res1.isError).toBeUndefined();

    await expect(memoryCard.locator(".workspace-pulse-value")).toHaveText(
      String(initialCount + 1),
    );

    // 2. Hiding tab closes /api/events EventSource
    await page.evaluate(() => {
      (
        window as unknown as {
          __setVisibility?: (state: DocumentVisibilityState) => void;
        }
      ).__setVisibility?.("hidden");
    });

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __sseTracker?: { closed: number; active: number };
              }
            ).__sseTracker,
        ),
      )
      .toMatchObject({ closed: 1, active: 0 });

    // Mutation while hidden does not update until tab returns
    const res2 = await client.callTool({
      name: "memory.entry.create",
      arguments: {
        retryKey: `sse-2-${suffix}`,
        input: {
          kind: "fact",
          title: `Live SSE Fact 2 ${suffix}`,
          body: "Caught up on visibility return.",
          scopeKind: "workspace",
        },
      },
    });
    expect(res2.isError).toBeUndefined();
    await expect(memoryCard.locator(".workspace-pulse-value")).toHaveText(
      String(initialCount + 1),
    );

    // 3. Returning to visible reconnects /api/events and invalidates missed queries
    await page.evaluate(() => {
      (
        window as unknown as {
          __setVisibility?: (state: DocumentVisibilityState) => void;
        }
      ).__setVisibility?.("visible");
    });

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __sseTracker?: { opened: number; active: number };
              }
            ).__sseTracker,
        ),
      )
      .toMatchObject({ opened: 2, active: 1 });

    await expect(memoryCard.locator(".workspace-pulse-value")).toHaveText(
      String(initialCount + 2),
    );
  } finally {
    await client.close();
    await transport.close();
  }
  expect(errors).toEqual([]);
});

test("visual QA captures Command Palette, Side-Peek Drawer, and Full-Page Record in light/dark desktop and mobile viewports", async ({
  page,
}, testInfo) => {
  const visualQaDir =
    process.env["VISUAL_QA_DIR"]?.trim() || testInfo.outputPath("visual-qa");
  mkdirSync(visualQaDir, { recursive: true });
  await login(page);

  const prefix = `Visual ${randomUUID().slice(0, 8)}`;
  const project = await action(page, "projects.project.create", {
    name: `${prefix} Onboarding`,
  });
  const task = await action(page, "projects.task.create", {
    projectId: project.id,
    title: `${prefix} Polish tokens & contrast`,
    description: "Verify Command Palette, Side-Peek Drawer, and Full-Page record views.",
  });

  await page.goto(`/projects?projectId=${project.id}`);
  await page.getByRole("button", { name: "List", exact: true }).click();

  // 1. Command Palette — Light Desktop, Dark Desktop, Dark Mobile
  await page.setViewportSize({ width: 1440, height: 900 });
  await setTheme(page, "light");
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog", {
    name: "Search workspace",
    exact: true,
  });
  await expect(palette).toBeVisible();
  await palette
    .getByLabel("Search workspace records", { exact: true })
    .fill(prefix);
  await expect(palette.getByText(task.title, { exact: true })).toBeVisible();
  await page.screenshot({
    path: path.join(visualQaDir, "command-palette-light-desktop.png"),
  });

  await setTheme(page, "dark");
  await page.screenshot({
    path: path.join(visualQaDir, "command-palette-dark-desktop.png"),
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(palette).toBeInViewport();
  await assertNoHorizontalOverflow(page);
  await page.screenshot({
    path: path.join(visualQaDir, "command-palette-dark-mobile.png"),
  });

  // 2. Side-Peek Drawer — Light Desktop, Dark Desktop, Light Mobile
  await page.setViewportSize({ width: 1440, height: 900 });
  await palette.getByText(task.title, { exact: true }).click();
  const drawer = page.getByRole("dialog", {
    name: "Task details",
    exact: true,
  });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByLabel("Task title", { exact: true })).toHaveValue(
    task.title,
  );
  await setTheme(page, "light");
  await page.screenshot({
    path: path.join(visualQaDir, "side-peek-light-desktop.png"),
  });

  await setTheme(page, "dark");
  await page.screenshot({
    path: path.join(visualQaDir, "side-peek-dark-desktop.png"),
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await setTheme(page, "light");
  await expect(drawer).toBeInViewport();
  await assertNoHorizontalOverflow(page);
  await page.screenshot({
    path: path.join(visualQaDir, "side-peek-light-mobile.png"),
  });

  // 3. Full-Page Record — Light Desktop, Dark Desktop, Dark Mobile
  await page.setViewportSize({ width: 1440, height: 900 });
  await drawer.getByRole("button", { name: "Open full page", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/task/${task.id}$`));
  await expect(page.getByLabel("Task title", { exact: true })).toHaveValue(
    task.title,
  );
  await setTheme(page, "light");
  await page.screenshot({
    path: path.join(visualQaDir, "full-page-light-desktop.png"),
  });

  await setTheme(page, "dark");
  await page.screenshot({
    path: path.join(visualQaDir, "full-page-dark-desktop.png"),
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.getByLabel("Task title", { exact: true })).toHaveValue(
    task.title,
  );
  await setTheme(page, "dark");
  await assertNoHorizontalOverflow(page);
  await page.screenshot({
    path: path.join(visualQaDir, "full-page-dark-mobile.png"),
  });
});
