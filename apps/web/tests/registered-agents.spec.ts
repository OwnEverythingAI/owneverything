import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createDb, coreSchema } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.use({ actionTimeout: 10000 });

test.beforeEach(async () => {
  await resetAuthTestState();
});

async function login(page: Page, email = fixture.ownerEmail) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Current work" }),
  ).toBeVisible();
}

async function action(page: Page, action: string, input: unknown) {
  return page.evaluate(
    async ({ action, input }) => {
      const response = await fetch("/api/actions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action,
          input,
          idempotencyKey: crypto.randomUUID(),
        }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(JSON.stringify(body));
      return body.result as unknown;
    },
    { action, input },
  );
}

test("owners register an agent, grant a project and issue a credential shown once", async ({
  page,
}) => {
  await login(page);
  const suffix = randomUUID().slice(0, 8);
  const project = (await action(page, "projects.project.create", {
    name: `Registered agent project ${suffix}`,
  })) as { id: string; name: string };
  await page.goto("/agents");
  await page
    .getByRole("button", { name: "Registered agents", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Registered agents", exact: true }),
  ).toBeVisible();

  const form = page.locator("form").filter({
    has: page.getByRole("button", { name: "Register agent" }),
  });
  await form.getByLabel("Name", { exact: true }).fill(`Helper ${suffix}`);
  await form.getByLabel("Agent ID", { exact: true }).fill(`helper-${suffix}`);
  await form
    .getByRole("combobox", { name: "Responsible member", exact: true })
    .selectOption({ label: "Browser editor" });
  await form.getByRole("button", { name: "Register agent" }).click();

  const detail = page.getByRole("region", { name: `Helper ${suffix}` });
  await expect(detail).toBeVisible();
  await expect(detail.getByText(`agent:helper-${suffix}`)).toBeVisible();
  await expect(detail.getByText("Active", { exact: true })).toBeVisible();

  await detail
    .getByRole("combobox", { name: project.name, exact: true })
    .selectOption("propose");
  await detail.getByLabel("May be named on published briefs and read them").check();
  await detail.getByRole("button", { name: "Save grants" }).click();
  await expect(detail.getByText("Version 2", { exact: false })).toBeVisible();
  const saved = (await action(page, "workspace.agent.get", {
    agentId: `agent:helper-${suffix}`,
  })) as { grants: { projects: unknown[]; briefs: boolean } };
  expect(saved.grants.projects).toEqual([{ id: project.id, access: "propose" }]);
  expect(saved.grants.briefs).toBe(true);

  await detail.getByLabel(/Read granted projects/).check();
  await detail.getByLabel(/Read briefs that name this agent/).check();
  await detail.getByRole("button", { name: "Issue credential" }).click();
  const secret = detail.getByTestId("agent-secret");
  await expect(secret).toHaveText(/^oe_agent_[A-Za-z0-9_-]{43}$/);
  const plaintext = (await secret.textContent())!;
  await expect(page.getByText(plaintext, { exact: true })).toHaveCount(1);
  await detail.getByRole("button", { name: "I have stored it" }).click();
  await expect(page.getByText(plaintext, { exact: true })).toHaveCount(0);
  await expect(detail.getByText("memory:read, project:read", { exact: true })).toBeVisible();
  await expect(
    detail.getByText("The credential has not been used yet.", { exact: false }),
  ).toBeVisible();

  // It is never shown again, even after reloading.
  await page.reload();
  await page
    .getByRole("button", { name: "Registered agents", exact: true })
    .click();
  await page
    .getByRole("button", { name: `Manage Helper ${suffix}`, exact: true })
    .click();
  await expect(
    page.getByRole("region", { name: `Helper ${suffix}` }),
  ).toBeVisible();
  expect(await page.content()).not.toContain(plaintext);

  // Disabling asks for confirmation and shows the state.
  await page.getByRole("button", { name: "Disable agent" }).click();
  const dialog = page.getByRole("dialog", { name: "Disable agent" });
  await dialog.getByRole("button", { name: "Disable agent" }).click();
  await expect(
    page
      .getByRole("region", { name: `Helper ${suffix}` })
      .getByText("Disabled", { exact: true }),
  ).toBeVisible();
});

test("editors do not see the registered agents tab", async ({ page }) => {
  await login(page, fixture.editorEmail);
  await page.goto("/agents");
  await expect(page.getByRole("heading", { name: "Agents", exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Registered agents", exact: true }),
  ).toHaveCount(0);
});
