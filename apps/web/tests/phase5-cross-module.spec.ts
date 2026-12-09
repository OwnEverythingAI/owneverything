import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.use({ actionTimeout: 10_000 });

async function login(page: Page, email = fixture.ownerEmail) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Current work" }),
  ).toBeVisible();
}

async function action<T = unknown>(
  page: Page,
  name: string,
  input: unknown,
): Promise<T> {
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: { action: name, input, idempotencyKey: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { result: T }).result;
}

async function setTheme(page: Page, scheme: "light" | "dark") {
  await page.emulateMedia({ colorScheme: scheme });
  const expectedBg =
    scheme === "dark" ? "rgb(24, 25, 28)" : "rgb(255, 255, 255)";
  await expect(page.locator("body")).toHaveCSS("background-color", expectedBg);
  await page.waitForTimeout(220);
}

async function assertNoHorizontalOverflow(page: Page) {
  const fits = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );
  expect(fits).toBe(true);
}

async function selectRangeInParagraph(
  page: Page,
  paragraphText: string,
  charCount?: number,
) {
  const editor = page.getByRole("textbox", {
    name: "Document content",
    exact: true,
  });
  const para = editor.locator("p").filter({ hasText: paragraphText }).first();
  await para.click();
  await para.evaluate((el, len) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const textNode = walker.nextNode() as Text | null;
    if (!textNode) throw new Error("No text node in paragraph");
    const endOffset =
      typeof len === "number" ? Math.min(len, textNode.length) : textNode.length;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, endOffset);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  }, charCount);
}

test("/embed inserts live Projects (list & board) and CRM (records & list) views inside Documents, opens Side-Peek Drawer, and degrades gracefully when disabled/invalid", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await resetAuthTestState(["crm"]);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page, fixture.ownerEmail);
  const suffix = randomUUID().slice(0, 6);

  const project = await action<{ id: string; key: string; name: string }>(
    page,
    "projects.project.create",
    { name: `Embed Project ${suffix}` },
  );
  const task = await action<{ id: string; identifier: string; title: string }>(
    page,
    "projects.task.create",
    {
      projectId: project.id,
      title: `Embed Issue ${suffix}`,
      status: "in_progress",
      priority: "high",
    },
  );

  const company = await action<{ id: string; name: string }>(
    page,
    "crm.company.create",
    {
      name: `Embed Co ${suffix}`,
      domain: `embed-${suffix}.example`,
      industry: "Platform",
    },
  );
  await action(page, "crm.deal.create", {
    name: `Embed Deal ${suffix}`,
    companyId: company.id,
    valueMinor: 420000,
    currency: "USD",
  });
  const crmList = await action<{ id: string; name: string }>(
    page,
    "crm.list.create",
    {
      name: `Embed Accounts ${suffix}`,
      targetKind: "company",
    },
  );
  await action(page, "crm.listEntry.add", {
    listId: crmList.id,
    targetKind: "company",
    targetId: company.id,
    stageOptionId: "qualified",
  });

  const space = await action<{ id: string }>(page, "documents.space.create", {
    name: `Embeds ${suffix}`,
    visibility: "workspace",
  });
  const doc = await action<{ id: string }>(page, "documents.document.create", {
    spaceId: space.id,
    title: `Live Dashboard ${suffix}`,
    body: 'Intro paragraph.\n\n:::embed{module="projects" view="unknown" label="Unknown View"}\n:::\n',
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/documents?documentId=${doc.id}`);

  const editor = page.getByRole("textbox", {
    name: "Document content",
    exact: true,
  });
  await expect(editor).toBeVisible();

  // Unknown embed view renders graceful fallback without throwing
  const unknownBlock = editor.locator(
    '.oe-embed-block[data-module="projects"][data-view="unknown"]',
  );
  await expect(unknownBlock).toBeVisible();
  await expect(unknownBlock.locator(".oe-embed-fallback")).toContainText(
    "This embedded view is no longer available.",
  );

  // 1. Insert Projects tasks (list) via /embed slash command
  await editor.locator("p").filter({ hasText: "Intro paragraph." }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/embed");

  const slashMenu = page.getByRole("listbox", {
    name: "Slash commands",
    exact: true,
  });
  await expect(slashMenu).toBeVisible();
  await slashMenu.getByRole("option", { name: /^Embed view/ }).click();

  const pickerDialog = page.getByRole("dialog", {
    name: "Embed live view",
    exact: true,
  });
  await expect(pickerDialog).toBeVisible();
  await pickerDialog.getByRole("tab", { name: /Projects tasks/ }).click();
  await pickerDialog.getByLabel("Project", { exact: true }).selectOption(project.id);
  await pickerDialog.getByLabel("Layout", { exact: true }).selectOption("list");
  await pickerDialog.getByRole("button", { name: "Save embed", exact: true }).click();
  await expect(pickerDialog).toBeHidden();

  const projectsEmbed = editor.locator(
    '.oe-embed-block[data-module="projects"][data-view="issues"]',
  );
  await expect(projectsEmbed).toBeVisible();
  await expect(projectsEmbed.locator(".oe-embed-projects-list")).toContainText(
    task.title,
  );

  // Click embedded issue row -> opens Side-Peek Drawer
  await projectsEmbed
    .locator(".oe-embed-issue-row")
    .filter({ hasText: task.title })
    .click();
  const taskDrawer = page.getByRole("dialog", {
    name: "Task",
    exact: true,
  });
  await expect(taskDrawer).toBeVisible();
  await expect(taskDrawer.getByLabel("Task title", { exact: true })).toHaveValue(
    task.title,
  );
  await taskDrawer
    .getByRole("button", { name: "Close record panel", exact: true })
    .click();
  await expect(taskDrawer).toBeHidden();

  // Configure Projects embed to switch layout from list -> board
  await projectsEmbed
    .getByRole("button", { name: "Configure", exact: true })
    .click();
  await projectsEmbed.getByLabel("Layout", { exact: true }).selectOption("board");
  await projectsEmbed.getByRole("button", { name: "Save embed", exact: true }).click();
  await expect(projectsEmbed.locator(".oe-embed-projects-board")).toBeVisible();
  await expect(projectsEmbed.locator(".oe-embed-projects-board")).toContainText(
    task.title,
  );

  // 2. Insert CRM records (Deals) via /embed slash command
  await editor.locator("p").filter({ hasText: "Intro paragraph." }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/embed");
  await expect(slashMenu).toBeVisible();
  await slashMenu.getByRole("option", { name: /^Embed view/ }).click();
  await expect(pickerDialog).toBeVisible();
  await pickerDialog.getByRole("tab", { name: /CRM records/ }).click();
  await pickerDialog.getByLabel("Record type", { exact: true }).selectOption("deal");
  await pickerDialog.getByLabel("Search query", { exact: true }).fill(suffix);
  await pickerDialog.getByRole("button", { name: "Save embed", exact: true }).click();
  await expect(pickerDialog).toBeHidden();

  const crmRecordsEmbed = editor.locator(
    '.oe-embed-block[data-module="crm"][data-view="records"]',
  );
  await expect(crmRecordsEmbed).toBeVisible();
  await expect(crmRecordsEmbed.locator(".oe-embed-crm-table")).toContainText(
    `Embed Deal ${suffix}`,
  );

  // 3. Insert CRM list via /embed slash command
  await editor.locator("p").filter({ hasText: "Intro paragraph." }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/embed");
  await expect(slashMenu).toBeVisible();
  await slashMenu.getByRole("option", { name: /^Embed view/ }).click();
  await expect(pickerDialog).toBeVisible();
  await pickerDialog.getByRole("tab", { name: /CRM list/ }).click();
  await pickerDialog.getByLabel("CRM list", { exact: true }).selectOption(crmList.id);
  await pickerDialog.getByRole("button", { name: "Save embed", exact: true }).click();
  await expect(pickerDialog).toBeHidden();

  const crmListEmbed = editor.locator(
    '.oe-embed-block[data-module="crm"][data-view="list"]',
  );
  await expect(crmListEmbed).toBeVisible();
  await expect(crmListEmbed.locator(".oe-embed-crm-table")).toContainText(
    company.name,
  );

  // Save checkpoint & reload -> all embeds persist via :::embed{...} Markdown
  await page.getByRole("button", { name: "Save checkpoint", exact: true }).click();
  await expect(
    page.getByText("All changes saved", { exact: true }),
  ).toBeVisible();
  await page.reload();

  await expect(
    editor.locator('.oe-embed-block[data-module="projects"][data-view="issues"] .oe-embed-projects-board'),
  ).toContainText(task.title);
  await expect(
    editor.locator('.oe-embed-block[data-module="crm"][data-view="records"] .oe-embed-crm-table'),
  ).toContainText(`Embed Deal ${suffix}`);
  await expect(
    editor.locator('.oe-embed-block[data-module="crm"][data-view="list"] .oe-embed-crm-table'),
  ).toContainText(company.name);

  // Disable CRM app -> CRM embeds gracefully degrade to fallback cards without throwing
  await resetAuthTestState([]);
  await page.reload();
  const disabledCrmBlock = editor
    .locator('.oe-embed-block[data-module="crm"][data-view="records"]')
    .first();
  await expect(disabledCrmBlock.locator(".oe-embed-fallback")).toContainText(
    "is not enabled in this workspace",
  );

  expect(errors).toEqual([]);
});

test("@ and [[ mention autocomplete, keyboard selection, hover peek, Side-Peek Drawer, document_references backlinks, and live chip refresh", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await resetAuthTestState(["crm"]);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page, fixture.ownerEmail);
  const suffix = randomUUID().slice(0, 6);

  const project = await action<{ id: string }>(page, "projects.project.create", {
    name: `Mention Proj ${suffix}`,
  });
  const task = await action<{
    id: string;
    identifier: string;
    title: string;
    version: number;
  }>(page, "projects.task.create", {
    projectId: project.id,
    title: `Mention Task ${suffix}`,
    status: "todo",
  });
  const company = await action<{ id: string; name: string }>(
    page,
    "crm.company.create",
    {
      name: `Mention Co ${suffix}`,
      domain: `mention-${suffix}.example`,
      industry: "Cloud",
    },
  );
  const space = await action<{ id: string }>(page, "documents.space.create", {
    name: `Mentions ${suffix}`,
    visibility: "workspace",
  });
  const targetDoc = await action<{ id: string; title: string }>(
    page,
    "documents.document.create",
    {
      spaceId: space.id,
      title: `Target Doc ${suffix}`,
      body: "Referenced target page.",
    },
  );
  const sourceDoc = await action<{ id: string; title: string }>(
    page,
    "documents.document.create",
    {
      spaceId: space.id,
      title: `Source Notes ${suffix}`,
      body: "Start typing mentions here.",
    },
  );

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/documents?documentId=${sourceDoc.id}`);

  const editor = page.getByRole("textbox", {
    name: "Document content",
    exact: true,
  });
  await expect(editor).toBeVisible();
  await editor.locator("p").filter({ hasText: "Start typing mentions here." }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");

  // 1. '@' trigger -> keyboard ArrowDown/ArrowUp/Enter selects Projects task
  await page.keyboard.type(`Track @Mention Task ${suffix}`);
  const mentionMenu = page.getByRole("listbox", {
    name: "Record mentions",
    exact: true,
  });
  await expect(mentionMenu).toBeVisible();
  await expect(
    mentionMenu.getByRole("option", { name: new RegExp(`Mention Task ${suffix}`) }),
  ).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");

  const taskChip = editor.locator(
    `.oe-record-chip[data-module="projects"][data-record-id="${task.id}"]`,
  );
  await expect(taskChip).toBeVisible();
  await expect(taskChip).toContainText(task.identifier);

  // 2. '[[' trigger -> selects CRM company + Target Doc
  await page.keyboard.type(`for [[Mention Co ${suffix}`);
  await expect(mentionMenu).toBeVisible();
  await expect(
    mentionMenu.getByRole("option", { name: new RegExp(`Mention Co ${suffix}`) }),
  ).toBeVisible();
  await page.keyboard.press("Enter");

  const companyChip = editor.locator(
    `.oe-record-chip[data-module="crm"][data-record-id="${company.id}"]`,
  );
  await expect(companyChip).toBeVisible();

  await page.keyboard.type(`and [[Target Doc ${suffix}`);
  await expect(mentionMenu).toBeVisible();
  await expect(
    mentionMenu.getByRole("option", { name: new RegExp(`Target Doc ${suffix}`) }),
  ).toBeVisible();
  await page.keyboard.press("Enter");

  const docChip = editor.locator(
    `.oe-record-chip[data-module="documents"][data-record-id="${targetDoc.id}"]`,
  );
  await expect(docChip).toBeVisible();

  // Save checkpoint -> creates document_references backlinks
  await page.getByRole("button", { name: "Save checkpoint", exact: true }).click();
  await expect(
    page.getByText("All changes saved", { exact: true }),
  ).toBeVisible();

  // Hover peek tooltip on task chip
  await taskChip.hover();
  const peek = page.locator(".oe-record-mention-peek[role='tooltip']");
  await expect(peek).toBeVisible();
  await expect(peek).toContainText(`Mention Task ${suffix}`);
  await expect(peek).toContainText("Status:");

  // Click chip -> opens Side-Peek Drawer
  await companyChip.click();
  const companyDrawer = page.getByRole("dialog", {
    name: "Company",
    exact: true,
  });
  await expect(companyDrawer).toBeVisible();
  await expect(companyDrawer.getByLabel("Name", { exact: true })).toHaveValue(
    company.name,
  );
  await companyDrawer
    .getByRole("button", { name: "Close record panel", exact: true })
    .click();
  await expect(companyDrawer).toBeHidden();

  // Live chip refresh via SSE / invalidation when target task title & status change
  await action(page, "projects.task.update", {
    id: task.id,
    expectedVersion: task.version,
    title: `Mention Task Live ${suffix}`,
    status: "in_progress",
  });
  await expect(taskChip).toContainText(`Mention Task Live ${suffix}`, {
    timeout: 10_000,
  });
  await expect(taskChip.locator(".oe-record-chip-status")).toContainText(
    "In progress",
  );

  // Verify document_references backlinks on targetDoc ("Linked from")
  await page.goto(`/documents?documentId=${targetDoc.id}`);
  await expect(
    page.locator(".document-linked-from"),
  ).toContainText(sourceDoc.title);

  // Verify CRM Company full-page "Documents" timeline filter shows sourceDoc
  await page.goto(`/crm/company/${company.id}`);
  const canvas = page.locator(".crm-record-canvas");
  await expect(canvas).toBeVisible();
  await canvas
    .getByRole("group", { name: "Timeline sources", exact: true })
    .getByRole("button", { name: "Documents", exact: true })
    .click();
  await expect(
    canvas.getByRole("list", { name: "Timeline", exact: true }),
  ).toContainText(sourceDoc.title);

  expect(errors).toEqual([]);
});

test("Workflow 1: Turn Doc selection / checklist into Projects tasks via Bubble Menu & Topbar with link-back", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await resetAuthTestState();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page, fixture.ownerEmail);
  const suffix = randomUUID().slice(0, 6);

  const project = await action<{ id: string; key: string; name: string }>(
    page,
    "projects.project.create",
    { name: `Workflow Proj ${suffix}` },
  );
  const space = await action<{ id: string }>(page, "documents.space.create", {
    name: `Workflows ${suffix}`,
    visibility: "workspace",
  });
  const doc = await action<{ id: string }>(page, "documents.document.create", {
    spaceId: space.id,
    projectId: project.id,
    title: `Sprint Checklist ${suffix}`,
    body: [
      `Bubble selection task ${suffix}`,
      "",
      `- [ ] Ship embed picker ${suffix}`,
      "- [x] Completed item should be skipped",
      `- [ ] Verify backlinks ${suffix}`,
    ].join("\n"),
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/documents?documentId=${doc.id}`);

  const editor = page.getByRole("textbox", {
    name: "Document content",
    exact: true,
  });
  await expect(editor).toBeVisible();

  // 1. Floating Bubble Menu entry point ("Create tasks")
  await selectRangeInParagraph(page, `Bubble selection task ${suffix}`);
  const bubble = page.locator(".oe-editor-bubble");
  await expect(bubble).toBeVisible();
  await bubble
    .getByRole("button", { name: "Create tasks", exact: true })
    .click();

  const issuesDialog = page.getByRole("dialog", {
    name: "Turn into tasks",
    exact: true,
  });
  await expect(issuesDialog).toBeVisible();
  await expect(
    issuesDialog.getByLabel("Task 1 title", { exact: true }),
  ).toHaveValue(`Bubble selection task ${suffix}`);
  await issuesDialog
    .getByRole("button", { name: "Close panel", exact: true })
    .click();
  await expect(issuesDialog).toBeHidden();

  // 2. Topbar entry point ("Turn into tasks") extracts unchecked checklist items & links back
  await page
    .locator(".document-topbar")
    .getByRole("button", { name: "Turn into tasks", exact: true })
    .click();
  await expect(issuesDialog).toBeVisible();
  await expect(issuesDialog.getByLabel("Target project", { exact: true })).toHaveValue(
    project.id,
  );

  const draftRows = issuesDialog
    .getByRole("list", { name: "Extracted task drafts", exact: true })
    .getByRole("listitem");
  await expect(draftRows).toHaveCount(2);
  await expect(
    issuesDialog.getByLabel("Task 1 title", { exact: true }),
  ).toHaveValue(`Ship embed picker ${suffix}`);
  await expect(
    issuesDialog.getByLabel("Task 2 title", { exact: true }),
  ).toHaveValue(`Verify backlinks ${suffix}`);

  await issuesDialog
    .getByRole("button", { name: "Create 2 tasks", exact: true })
    .click();
  await expect(issuesDialog.locator(".doc-workflow-status")).toContainText(
    "Created 2 tasks.",
  );
  await issuesDialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(issuesDialog).toBeHidden();

  // Clickable linked issue chips appended and saved cleanly
  await expect(editor).toContainText("Linked tasks");
  await expect(
    editor.locator('.oe-record-chip[data-module="projects"][data-type="task"]'),
  ).toHaveCount(2);
  await expect(
    page.getByText("All changes saved", { exact: true }),
  ).toBeVisible();

  await page.reload();
  await expect(
    editor.locator('.oe-record-chip[data-module="projects"][data-type="task"]'),
  ).toHaveCount(2);

  expect(errors).toEqual([]);
});

test("Workflow 2: Enrich CRM Record (Domain override + Autonomous Agent Research) & ListWorkspace (Enrich list / Enrich selected) preserve Phase 4 Enrich", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await resetAuthTestState(["crm"]);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page, fixture.ownerEmail);
  const suffix = randomUUID().slice(0, 6);

  // Seed Ollama connection + active & paused registered agent profiles for Autonomous Agent Research
  const members = await action<Array<{ id: string; name: string }>>(
    page,
    "workspace.member.list",
    {},
  );
  const ownerMember =
    members.find((m) => m.name === "Browser owner") ?? members[0]!;
  const conn = await action<{ id: string }>(page, "agents.connection.save", {
    id: null,
    expectedVersion: null,
    name: `Ollama Research ${suffix}`,
    provider: "ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    models: [
      {
        id: "llama3.2",
        inputMicroUsdPerMillion: 0,
        outputMicroUsdPerMillion: 0,
      },
    ],
  });
  const activeAgentId = `agent:research-active-${suffix.toLowerCase()}`;
  const pausedAgentId = `agent:research-paused-${suffix.toLowerCase()}`;
  await action(page, "workspace.agent.register", {
    agentId: activeAgentId,
    name: `Active Researcher ${suffix}`,
    responsibleUserId: ownerMember.id,
  });
  await action(page, "workspace.agent.register", {
    agentId: pausedAgentId,
    name: `Paused Researcher ${suffix}`,
    responsibleUserId: ownerMember.id,
  });
  await action(page, "agents.profile.save", {
    agentId: activeAgentId,
    runnerKind: "builtin",
    connectionId: conn.id,
    model: "llama3.2",
    systemInstructions: "Research CRM accounts.",
  });
  await action(page, "agents.profile.save", {
    agentId: pausedAgentId,
    runnerKind: "builtin",
    connectionId: conn.id,
    model: "llama3.2",
    systemInstructions: "Paused agent.",
  });
  await action(page, "agents.agent.pause", {
    agentId: pausedAgentId,
    reason: "Test paused filtering",
  });

  // Seed Companies: one without domain (Domain override test), one with domain (Phase 4 Enrich + List enrich)
  const noDomainCo = await action<{ id: string; name: string }>(
    page,
    "crm.company.create",
    { name: `NoDomain Co ${suffix}` },
  );
  const withDomainCo = await action<{ id: string; name: string }>(
    page,
    "crm.company.create",
    {
      name: `WithDomain Co ${suffix}`,
      domain: `withdomain-${suffix}.example`,
    },
  );
  const list = await action<{ id: string; name: string }>(
    page,
    "crm.list.create",
    {
      name: `Enrich List ${suffix}`,
      targetKind: "company",
    },
  );
  const entry1 = await action<{ id: string }>(page, "crm.listEntry.add", {
    listId: list.id,
    targetKind: "company",
    targetId: withDomainCo.id,
    stageOptionId: "lead",
  });
  await action(page, "crm.listEntry.add", {
    listId: list.id,
    targetKind: "company",
    targetId: noDomainCo.id,
    stageOptionId: "lead",
  });

  // 1. CRM Record canvas: Phase 4 "Enrich" still works + "AI enrich" opens EnrichConfirmDialog
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/crm/company/${withDomainCo.id}`);
  const canvas = page.locator(".crm-record-canvas");
  await expect(canvas).toBeVisible();
  await canvas.getByRole("button", { name: "Enrich", exact: true }).click();
  await expect(canvas.locator(".crm-enrichment-badge")).toHaveText(
    "Enrichment: pending",
  );

  // On NoDomain Co: "AI enrich" -> Domain override + Autonomous Agent Research
  await page.goto(`/crm/company/${noDomainCo.id}`);
  await expect(canvas).toBeVisible();
  await canvas
    .getByRole("button", { name: "Enrichment options", exact: true })
    .click();

  const enrichDialog = page.getByRole("dialog", {
    name: `Enrich ${noDomainCo.name}`,
    exact: true,
  });
  await expect(enrichDialog).toBeVisible();

  // Verify active vs paused agent profile UX and trigger agent research
  const agentSelect = enrichDialog.getByLabel("Research agent", { exact: true });
  await agentSelect.selectOption(activeAgentId);
  await expect(agentSelect).toHaveValue(activeAgentId);
  const pausedOption = agentSelect.locator(`option[value="${pausedAgentId}"]`);
  await expect(pausedOption).toHaveAttribute("disabled", "");
  await expect(pausedOption).toContainText("(Paused)");
  await enrichDialog
    .getByRole("button", { name: "Run agent research", exact: true })
    .click();
  await expect(enrichDialog).toContainText(
    "External effects await review in Approvals.",
  );

  // Domain override enrichment
  await enrichDialog
    .getByLabel("Domain override", { exact: true })
    .fill(`https://override-${suffix}.example/about`);
  await enrichDialog
    .getByRole("button", { name: "Queue enrichment", exact: true })
    .click();
  await expect(enrichDialog).toBeHidden();
  await expect(canvas.locator(".crm-enrichment-badge")).toHaveText(
    "Enrichment: pending",
  );

  const jobs = await action<Array<{ domain: string; status: string }>>(
    page,
    "crm.enrichment.list",
    { targetKind: "company", targetId: noDomainCo.id },
  );
  expect(jobs[0]?.domain).toBe(`override-${suffix}.example`);

  // 2. ListWorkspace: "Enrich list" (tallies queued + skipped for missing domain) & "Enrich selected"
  const missingDomainCo2 = await action<{ id: string; name: string }>(
    page,
    "crm.company.create",
    { name: `StillMissing ${suffix}` },
  );
  await action(page, "crm.listEntry.add", {
    listId: list.id,
    targetKind: "company",
    targetId: missingDomainCo2.id,
    stageOptionId: "lead",
  });

  await page.goto("/crm");
  await page
    .getByRole("navigation", { name: "CRM navigation", exact: true })
    .getByRole("link", { name: list.name, exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: list.name, exact: true }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Enrich list", exact: true }).click();
  const batchDialog = page.getByRole("dialog", {
    name: "Enrich 3 records",
    exact: true,
  });
  await expect(batchDialog).toBeVisible();
  await batchDialog
    .getByRole("button", { name: "Queue 3 records", exact: true })
    .click();
  await expect(
    batchDialog.getByRole("status").filter({ hasText: "Queued enrichment" }),
  ).toContainText(
    "Queued enrichment for 1 record, 2 skipped (missing domain/email).",
  );
  await batchDialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(batchDialog).toBeHidden();

  // Select 1 row -> "Enrich selected"
  await page.getByLabel(`Select row ${entry1.id}`, { exact: true }).check();
  const bulkBar = page.getByRole("region", {
    name: "List bulk actions",
    exact: true,
  });
  await expect(bulkBar).toContainText("1 selected");
  await bulkBar.getByRole("button", { name: "Enrich selected", exact: true }).click();
  const selectedDialog = page.getByRole("dialog", {
    name: `Enrich ${withDomainCo.name}`,
    exact: true,
  });
  await expect(selectedDialog).toBeVisible();
  await selectedDialog
    .getByRole("button", { name: "Queue enrichment", exact: true })
    .click();
  await expect(selectedDialog).toBeHidden();

  expect(errors).toEqual([]);
});

test("Workflow 3: Promote Doc section to Business Memory via Bubble Menu & Topbar with scopeId: null and Open in Memory navigation", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await resetAuthTestState(["crm"]);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page, fixture.ownerEmail);
  const suffix = randomUUID().slice(0, 6);

  const company = await action<{ id: string; name: string }>(
    page,
    "crm.company.create",
    { name: `Memory Customer ${suffix}`, domain: `mem-${suffix}.example` },
  );
  const space = await action<{ id: string }>(page, "documents.space.create", {
    name: `Memory Docs ${suffix}`,
    visibility: "workspace",
  });
  const doc = await action<{ id: string }>(page, "documents.document.create", {
    spaceId: space.id,
    companyId: company.id,
    title: `Architecture RFC ${suffix}`,
    body: [
      "## Decision Summary",
      "",
      `Use Postgres LISTEN/NOTIFY for zero-Redis live sync ${suffix}.`,
    ].join("\n"),
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/documents?documentId=${doc.id}`);

  const editor = page.getByRole("textbox", {
    name: "Document content",
    exact: true,
  });
  await expect(editor).toBeVisible();

  // 1. Bubble Menu entry point on selected section
  await selectRangeInParagraph(
    page,
    `Use Postgres LISTEN/NOTIFY for zero-Redis live sync ${suffix}.`,
  );
  const bubble = page.locator(".oe-editor-bubble");
  await expect(bubble).toBeVisible();
  await bubble
    .getByRole("button", { name: "Promote to Memory", exact: true })
    .click();

  const memDialog = page.getByRole("dialog", {
    name: "Promote to Memory",
    exact: true,
  });
  await expect(memDialog).toBeVisible();
  // Auto-defaults to customer scope when doc.companyId is set
  await expect(memDialog.getByLabel("Memory scope", { exact: true })).toHaveValue(
    "customer",
  );
  // Switch to Workspace scope (verifies scopeId: null is sent cleanly)
  await memDialog
    .getByLabel("Memory scope", { exact: true })
    .selectOption("workspace");
  await memDialog.getByLabel("Entry kind", { exact: true }).selectOption("decision");
  const promotedTitle = `Zero-Redis Sync Decision ${suffix}`;
  await memDialog
    .getByLabel("Memory title", { exact: true })
    .fill(promotedTitle);
  await memDialog
    .getByLabel("Memory tags", { exact: true })
    .fill("architecture, phase5");
  await memDialog
    .getByRole("button", { name: "Save to Memory", exact: true })
    .click();
  await expect(memDialog).toBeHidden();

  // Toast shows "Open in Memory" action -> opens Knowledge entry drawer
  const openBtn = page.getByRole("button", {
    name: "Open in Memory",
    exact: true,
  });
  await expect(openBtn).toBeVisible();
  await openBtn.click();

  const entryDrawer = page.getByRole("dialog", {
    name: "Knowledge entry",
    exact: true,
  });
  await expect(entryDrawer).toBeVisible();
  await expect(entryDrawer).toContainText(promotedTitle);
  await expect(entryDrawer).toContainText(`/documents?documentId=${doc.id}`);
  await entryDrawer
    .getByRole("button", { name: "Close record panel", exact: true })
    .click();

  // 2. Topbar "Promote to Memory" button also opens dialog pre-filled with doc title & body
  await page
    .locator(".document-topbar")
    .getByRole("button", { name: "Promote to Memory", exact: true })
    .click();
  await expect(memDialog).toBeVisible();
  await expect(memDialog.getByLabel("Memory title", { exact: true })).toHaveValue(
    `Architecture RFC ${suffix}`,
  );
  await memDialog.getByRole("button", { name: "Cancel", exact: true }).click();

  expect(errors).toEqual([]);
});

test("Visual QA captures Phase 5 cross-module Documents embeds/mentions and CRM Enrich in light & dark desktop and mobile viewports", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  await resetAuthTestState(["crm"]);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  const visualQaDir =
    process.env["VISUAL_QA_DIR"]?.trim() || testInfo.outputPath("visual-qa");
  mkdirSync(visualQaDir, { recursive: true });

  await login(page, fixture.ownerEmail);
  const suffix = randomUUID().slice(0, 6);

  const project = await action<{ id: string; name: string }>(
    page,
    "projects.project.create",
    { name: `Launch ${suffix}` },
  );
  const task = await action<{ id: string; identifier: string; title: string }>(
    page,
    "projects.task.create",
    {
      projectId: project.id,
      title: `Finalize rollout ${suffix}`,
      status: "in_progress",
      priority: "high",
    },
  );
  const company = await action<{ id: string; name: string }>(
    page,
    "crm.company.create",
    {
      name: `Northwind Cloud ${suffix}`,
      domain: `northwind-${suffix}.example`,
      industry: "Cloud",
    },
  );
  await action(page, "crm.deal.create", {
    name: `Enterprise Expansion ${suffix}`,
    companyId: company.id,
    valueMinor: 350000,
    currency: "USD",
  });
  const memEntry = await action<{ id: string; title: string }>(
    page,
    "memory.entry.create",
    {
      kind: "decision",
      title: `SSE Live Sync Standard ${suffix}`,
      body: "Use Postgres LISTEN/NOTIFY for workspace invalidation.",
      scopeKind: "workspace",
      scopeId: null,
      tags: ["architecture"],
      sourceKind: "manual",
    },
  );

  const space = await action<{ id: string }>(page, "documents.space.create", {
    name: `Cross-Module ${suffix}`,
    visibility: "workspace",
  });
  const doc = await action<{ id: string }>(page, "documents.document.create", {
    spaceId: space.id,
    companyId: company.id,
    projectId: project.id,
    title: `Q4 Cross-Module Brief ${suffix}`,
    icon: "⚡",
    body: [
      "# Executive Brief",
      "",
      `Tracking [${task.identifier} ${task.title}](/projects?recordModule=projects&recordType=task&recordId=${task.id}) for [${company.name}](/crm?recordModule=crm&recordType=company&recordId=${company.id}) alongside [${memEntry.title}](/memory?recordModule=memory&recordType=entry&recordId=${memEntry.id}).`,
      "",
      ':::embed{module="projects" view="issues" label="Launch Issues"}',
      JSON.stringify({ projectId: project.id, layout: "list", limit: 10 }),
      ":::",
      "",
      ':::embed{module="crm" view="records" label="Active Deals"}',
      JSON.stringify({ entity: "deal", query: suffix, limit: 10 }),
      ":::",
    ].join("\n"),
  });

  // 1. Documents Cross-Module Canvas (Desktop Light & Dark)
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/documents?documentId=${doc.id}`);
  const editor = page.getByRole("textbox", {
    name: "Document content",
    exact: true,
  });
  await expect(
    editor.locator(`.oe-record-chip[data-record-id="${task.id}"]`),
  ).toBeVisible();
  await expect(
    editor.locator('.oe-embed-block[data-module="projects"] .oe-embed-projects-list'),
  ).toContainText(task.title);
  await expect(
    editor.locator('.oe-embed-block[data-module="crm"] .oe-embed-crm-table'),
  ).toContainText(`Enterprise Expansion ${suffix}`);

  await setTheme(page, "light");
  await page.screenshot({
    path: path.join(visualQaDir, "phase5-docs-embeds-light-desktop.png"),
  });
  await setTheme(page, "dark");
  await page.screenshot({
    path: path.join(visualQaDir, "phase5-docs-embeds-dark-desktop.png"),
  });

  // 2. Documents Cross-Module Canvas (Mobile 390x844 Light & Dark, zero horizontal overflow)
  await page.setViewportSize({ width: 390, height: 844 });
  const collapseBtn = page.getByRole("button", {
    name: "Collapse sidebar",
    exact: true,
  });
  if (await collapseBtn.isVisible()) {
    await collapseBtn.click();
  }
  await setTheme(page, "light");
  await assertNoHorizontalOverflow(page);
  await page.screenshot({
    path: path.join(visualQaDir, "phase5-docs-embeds-light-mobile.png"),
  });
  await setTheme(page, "dark");
  await assertNoHorizontalOverflow(page);
  await page.screenshot({
    path: path.join(visualQaDir, "phase5-docs-embeds-dark-mobile.png"),
  });

  // 3. CRM EnrichConfirmDialog (Desktop Light & Dark)
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/crm/company/${company.id}`);
  const canvas = page.locator(".crm-record-canvas");
  await expect(canvas).toBeVisible();
  await canvas
    .getByRole("button", { name: "Enrichment options", exact: true })
    .click();
  await expect(
    page.getByRole("dialog", { name: `Enrich ${company.name}`, exact: true }),
  ).toBeVisible();

  await setTheme(page, "light");
  await page.screenshot({
    path: path.join(visualQaDir, "phase5-crm-enrich-light-desktop.png"),
  });
  await setTheme(page, "dark");
  await page.screenshot({
    path: path.join(visualQaDir, "phase5-crm-enrich-dark-desktop.png"),
  });

  expect(errors).toEqual([]);
});
