import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createDb, coreSchema } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.use({ timezoneId: "America/Denver" });
test.beforeEach(async () => {
  await resetAuthTestState(["calendar"]);
});
async function login(page: Page, email = fixture.editorEmail) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Current work" })).toBeVisible();
}
async function action(page: Page, name: string, input: unknown) {
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: { action: name, input, idempotencyKey: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).result;
}
const calendarUrl = (view: string, anchor: string) =>
  `/calendar?${new URLSearchParams({ "view.calendar": JSON.stringify({ view, anchor }) })}`;

test("month and week views show recurring events and move with the keyboard", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page);
  const { teamCalendarId } = await action(page, "calendar.calendar.ensure", {});
  const title = `Spec review ${randomUUID().slice(0, 8)}`;
  await action(page, "calendar.event.create", {
    calendarId: teamCalendarId,
    title,
    timeZone: "America/Denver",
    start: { date: "2027-03-10", time: "10:00" },
    end: { date: "2027-03-10", time: "11:00" },
    recurrence: { frequency: "weekly", weekdays: [3], until: "2027-03-24" },
  });
  await page.goto(calendarUrl("month", "2027-03-10"));
  await expect(page.getByRole("heading", { name: "March 2027" })).toBeVisible();
  const chips = page.locator(".calendar-chip").filter({ hasText: title });
  await expect(chips).toHaveCount(3);
  await expect(chips.first()).toContainText("10:00");
  await page.keyboard.press("w");
  await expect(page.getByRole("heading", { name: "Mar 8 – Mar 14, 2027" })).toBeVisible();
  const blocks = page.locator(".calendar-block").filter({ hasText: title });
  await expect(blocks).toHaveCount(1);
  await page.keyboard.press("n");
  await expect(page.getByRole("heading", { name: "Mar 15 – Mar 21, 2027" })).toBeVisible();
  await expect(blocks).toHaveCount(1);
  await page.keyboard.press("n");
  await page.keyboard.press("n");
  await expect(page.getByRole("heading", { name: "Mar 29 – Apr 4, 2027" })).toBeVisible();
  await expect(blocks).toHaveCount(0);
  await page.keyboard.press("p");
  await page.keyboard.press("a");
  await expect(page.getByRole("list", { name: "Agenda" })).toContainText(title);
  await page.keyboard.press("m");
  await expect(page.getByRole("heading", { name: "March 2027" })).toBeVisible();
  await page.reload();
  await expect(chips).toHaveCount(3);
  await page.keyboard.press("t");
  await expect(page.getByRole("heading", { name: "March 2027" })).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  expect(errors).toEqual([]);
});

test("create an event in the transient panel and edit it in the record panel", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page);
  await action(page, "calendar.calendar.ensure", {});
  const title = `Kickoff ${randomUUID().slice(0, 8)}`;
  await page.goto(calendarUrl("week", "2027-04-14"));
  await page.getByRole("button", { name: "New event", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New event" });
  await dialog.getByLabel("Title", { exact: true }).fill(title);
  await dialog.getByLabel("Starts", { exact: true }).fill("2027-04-14");
  await dialog.getByLabel("Start time", { exact: true }).fill("13:00");
  await dialog.getByLabel("Ends", { exact: true }).fill("2027-04-14");
  await dialog.getByLabel("End time", { exact: true }).fill("14:30");
  await dialog.getByLabel("Time zone", { exact: true }).fill("America/Denver");
  await dialog.getByLabel("Location", { exact: true }).fill("North room");
  await dialog.getByLabel("Description", { exact: true }).fill("Agenda with **bold** text");
  await dialog.getByRole("button", { name: "Create event", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Event", exact: true });
  await expect(panel.getByRole("heading", { name: title })).toBeVisible();
  await expect(panel).toContainText("North room");
  await expect(panel.locator(".calendar-markdown strong")).toHaveText("bold");
  await expect(page.locator(".calendar-block").filter({ hasText: title })).toContainText("1:00");
  await panel.getByRole("button", { name: "Edit event", exact: true }).click();
  await panel.getByLabel("Title", { exact: true }).fill(`${title} (moved)`);
  await panel.getByLabel("Start time", { exact: true }).fill("15:00");
  await panel.getByLabel("End time", { exact: true }).fill("16:00");
  await panel.getByRole("button", { name: "Save event", exact: true }).click();
  await expect(panel.getByText("Event saved (version 2).")).toBeVisible();
  await expect(panel.getByRole("heading", { name: `${title} (moved)` })).toBeVisible();
  await panel.getByRole("button", { name: "Close record panel" }).click();
  await expect(page.locator(".calendar-block").filter({ hasText: `${title} (moved)` })).toContainText(
    "3:00",
  );
  expect(errors).toEqual([]);
});

test("an invited viewer reads the event and answers only for themself", async ({ browser, page }) => {
  await login(page);
  const { personalCalendarId } = await action(page, "calendar.calendar.ensure", {});
  const members: { id: string; name: string }[] = await action(page, "workspace.member.list", {
    limit: 100,
  });
  const viewer = members.find((m) => m.name === "Browser viewer")!;
  const title = `Private sync ${randomUUID().slice(0, 8)}`;
  await action(page, "calendar.event.create", {
    calendarId: personalCalendarId,
    title,
    timeZone: "America/Denver",
    start: { date: "2027-05-12", time: "09:00" },
    end: { date: "2027-05-12", time: "09:30" },
    attendees: { members: [viewer.id], contacts: [] },
  });
  const context = await browser.newContext({ timezoneId: "America/Denver" });
  const other = await context.newPage();
  try {
    await login(other, fixture.viewerEmail);
    await other.goto(calendarUrl("week", "2027-05-12"));
    const block = other.locator(".calendar-block").filter({ hasText: title });
    await expect(block).toHaveClass(/invitation/);
    await expect(block).toHaveClass(/unanswered/);
    await block.click();
    const panel = other.getByRole("dialog", { name: "Event", exact: true });
    await expect(panel).toContainText("Invitation");
    await expect(panel.getByRole("button", { name: "Edit event" })).toHaveCount(0);
    await panel.getByRole("button", { name: "Going", exact: true }).click();
    await expect(panel.getByText("Response saved: Going.")).toBeVisible();
    await expect(panel.getByRole("button", { name: "Going", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(panel.locator(".calendar-attendees")).toContainText("Going");
  } finally {
    await context.close();
  }
  // The organizer sees the answer.
  await page.goto(calendarUrl("week", "2027-05-12"));
  await page.locator(".calendar-block").filter({ hasText: title }).click();
  await expect(
    page.getByRole("dialog", { name: "Event", exact: true }).locator(".calendar-attendees"),
  ).toContainText("Browser viewer");
  await expect(
    page.getByRole("dialog", { name: "Event", exact: true }).locator(".calendar-attendees"),
  ).toContainText("Going");
});
