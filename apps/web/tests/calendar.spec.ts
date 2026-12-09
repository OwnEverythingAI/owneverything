import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { createDb } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.use({ timezoneId: "America/Denver" });
test.beforeEach(async () => {
  await resetAuthTestState(["calendar"]);
  // A month cell shows only the events that fit, so events left by an earlier run would hide new ones.
  const connection = createDb(process.env["DATABASE_URL"]!);
  try {
    await connection.db.execute(
      sql`delete from calendar_events where organization_id=${fixture.organizationId}`,
    );
  } finally {
    await connection.close();
  }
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
  // An unknown time zone is refused at its field before anything is sent.
  await dialog.getByLabel("Time zone", { exact: true }).fill("Mars/Phobos");
  await dialog.getByRole("button", { name: "Create event", exact: true }).click();
  await expect(dialog.getByLabel("Time zone", { exact: true })).toBeFocused();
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
  // The event keeps its title while it is edited, and focus moves into the form.
  await expect(panel.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await expect(panel.getByLabel("Title", { exact: true })).toBeFocused();
  await panel.getByLabel("Title", { exact: true }).fill(`${title} (moved)`);
  await panel.getByLabel("Start time", { exact: true }).fill("15:00");
  // A refused save is reported in the action bar, in view, and the pressed button keeps focus.
  const save = panel.getByRole("button", { name: "Save event", exact: true });
  await save.click();
  await expect(panel.getByRole("alert")).toHaveText("An event must end after it starts");
  await expect(panel.getByRole("alert")).toBeInViewport();
  await expect(save).toBeFocused();
  await panel.getByLabel("End time", { exact: true }).fill("16:00");
  await save.click();
  await expect(panel.getByText("Event saved (version 2).")).toBeVisible();
  await expect(panel.getByRole("heading", { name: `${title} (moved)` })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Edit event", exact: true })).toBeFocused();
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

test("the sidebar opens settings for a calendar and shows or hides calendars", async ({ page }) => {
  await login(page);
  const { teamCalendarId, personalCalendarId } = await action(page, "calendar.calendar.ensure", {});
  const { calendars }: { calendars: { id: string; name: string }[] } = await action(
    page,
    "calendar.calendar.list",
    {},
  );
  const team = calendars.find((c) => c.id === teamCalendarId)!;
  const personal = calendars.find((c) => c.id === personalCalendarId)!;
  const suffix = randomUUID().slice(0, 8);
  const created: { id: string; version: number }[] = [];
  for (const [calendarId, title] of [
    [team.id, `Team sync ${suffix}`],
    [personal.id, `Own sync ${suffix}`],
  ])
    created.push(
      await action(page, "calendar.event.create", {
        calendarId,
        title,
        timeZone: "America/Denver",
        start: { date: "2027-07-14", time: "10:00" },
        end: { date: "2027-07-14", time: "11:00" },
      }),
    );
  await page.goto(calendarUrl("week", "2027-07-14"));
  const views = page.getByRole("navigation", { name: "Calendar views" });
  await views.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
  await page
    .getByRole("group", { name: "Calendar settings" })
    .getByRole("button", { name: personal.name })
    .click();
  await expect(page.getByRole("heading", { name: "Sharing", exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sharing", exact: true })).toBeVisible();
  await views.getByRole("button", { name: "Events", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Jul 12 – Jul 18, 2027" })).toBeVisible();
  const teamBlock = page.locator(".calendar-block").filter({ hasText: `Team sync ${suffix}` });
  const ownBlock = page.locator(".calendar-block").filter({ hasText: `Own sync ${suffix}` });
  await expect(teamBlock).toHaveCount(1);
  await expect(ownBlock).toHaveCount(1);
  const shown = page.getByRole("group", { name: "Calendars shown" });
  await shown.getByRole("checkbox", { name: team.name }).uncheck();
  await expect(teamBlock).toHaveCount(0);
  await expect(ownBlock).toHaveCount(1);
  // Shortcuts still work with the focus on a calendar's checkbox.
  await page.keyboard.press("a");
  await expect(page.getByRole("heading", { name: "Jul 14 – Aug 12, 2027" })).toBeVisible();
  const agenda = page.getByRole("list", { name: "Agenda" });
  await expect(agenda).toContainText(`Own sync ${suffix}`);
  await expect(agenda).not.toContainText(`Team sync ${suffix}`);
  await page.keyboard.press("w");
  for (const calendar of calendars.filter((c) => c.id !== team.id))
    await shown.getByRole("checkbox", { name: calendar.name }).uncheck();
  await expect(ownBlock).toHaveCount(0);
  await expect(page.getByText("All calendars are hidden.")).toBeVisible();
  await page.getByRole("button", { name: "Show all calendars", exact: true }).click();
  await expect(teamBlock).toHaveCount(1);
  await expect(ownBlock).toHaveCount(1);
  for (const event of created)
    await action(page, "calendar.event.delete", { id: event.id, expectedVersion: event.version });
});

test("a full day in the month links to its agenda", async ({ page }) => {
  await login(page);
  const { teamCalendarId } = await action(page, "calendar.calendar.ensure", {});
  const suffix = randomUUID().slice(0, 8);
  const created: { id: string; version: number }[] = [];
  for (let hour = 8; hour < 16; hour++)
    created.push(
      await action(page, "calendar.event.create", {
        calendarId: teamCalendarId,
        title: `Slot ${hour} ${suffix}`,
        timeZone: "America/Denver",
        start: { date: "2027-08-11", time: `${String(hour).padStart(2, "0")}:00` },
        end: { date: "2027-08-11", time: `${String(hour).padStart(2, "0")}:30` },
      }),
    );
  await page.goto(calendarUrl("month", "2027-08-11"));
  const day = page.getByRole("gridcell", { name: /^Wednesday, August 11: \d+ events$/ });
  const more = day.locator(".calendar-more");
  await expect(more).toHaveText(/^\+\d+ more$/);
  await more.click();
  await expect(page.getByRole("heading", { name: "Aug 11 – Sep 9, 2027" })).toBeVisible();
  await expect(page.getByRole("list", { name: "Agenda" })).toContainText(`Slot 15 ${suffix}`);
  for (const event of created)
    await action(page, "calendar.event.delete", { id: event.id, expectedVersion: event.version });
});

test("deleting an event closes its record panel", async ({ page }) => {
  await login(page);
  const { teamCalendarId } = await action(page, "calendar.calendar.ensure", {});
  const title = `Short-lived ${randomUUID().slice(0, 8)}`;
  await action(page, "calendar.event.create", {
    calendarId: teamCalendarId,
    title,
    timeZone: "America/Denver",
    start: { date: "2027-09-15", time: "10:00" },
    end: { date: "2027-09-15", time: "11:00" },
  });
  await page.goto(calendarUrl("week", "2027-09-15"));
  const block = page.locator(".calendar-block").filter({ hasText: title });
  await block.click();
  const panel = page.getByRole("dialog", { name: "Event", exact: true });
  await panel.getByRole("button", { name: "Delete event", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Delete event", exact: true })
    .getByRole("button", { name: "Delete event", exact: true })
    .click();
  await expect(panel).toHaveCount(0);
  await expect(block).toHaveCount(0);
});

test.describe("with CRM enabled", () => {
  test.beforeEach(async () => {
    await resetAuthTestState(["calendar", "crm"]);
  });

  test("the event form invites a member and a contact found by search", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await login(page);
    await action(page, "calendar.calendar.ensure", {});
    const suffix = randomUUID().slice(0, 8);
    const company = await action(page, "crm.company.create", { name: `Guest company ${suffix}` });
    await action(page, "crm.contact.create", {
      displayName: `Guest ${suffix}`,
      companyId: company.id,
    });
    const title = `Guest review ${suffix}`;
    await page.goto(calendarUrl("week", "2027-10-13"));
    await page.getByRole("button", { name: "New event", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New event" });
    await dialog.getByLabel("Title", { exact: true }).fill(title);
    await dialog.getByLabel("Starts", { exact: true }).fill("2027-10-13");
    await dialog.getByLabel("Ends", { exact: true }).fill("2027-10-13");
    const members = dialog.getByRole("button", { name: "Members attending", exact: true });
    await members.click();
    await page.getByRole("option", { name: "Browser viewer" }).click();
    // Escape closes the list of members, not the dialog under it.
    await page.keyboard.press("Escape");
    await expect(page.getByRole("option", { name: "Browser viewer" })).toHaveCount(0);
    await expect(members).toHaveText("Browser viewer");
    await dialog.getByRole("button", { name: "Find a contact", exact: true }).click();
    await page.getByPlaceholder("Search contacts…").fill(suffix);
    await expect(page.getByRole("option", { name: `Guest ${suffix}` })).toBeVisible();
    // Enter picks the match; it does not submit the form.
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("button", { name: `Remove Guest ${suffix}` })).toBeVisible();
    await dialog.getByRole("button", { name: "Create event", exact: true }).click();
    const panel = page.getByRole("dialog", { name: "Event", exact: true });
    await expect(panel.getByRole("heading", { name: title })).toBeVisible();
    const attendees = panel.locator(".calendar-attendees");
    await expect(attendees).toContainText("Browser viewer");
    await expect(attendees).toContainText(`Guest ${suffix}`);
    expect(errors).toEqual([]);
  });
});

test.describe("in a browser set to another language", () => {
  test.use({ locale: "de-DE" });

  test("a shared week link renders the same text on the server and in the browser", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await login(page);
    await action(page, "calendar.calendar.ensure", {});
    const response = await page.request.get(calendarUrl("week", "2027-03-10"));
    expect(await response.text()).toMatch(/Mar 8(\u00a0|&nbsp;)– Mar 14, 2027/);
    await page.goto(calendarUrl("week", "2027-03-10"));
    await expect(page.getByRole("heading", { name: "Mar 8 – Mar 14, 2027" })).toBeVisible();
    await expect(page.locator(".calendar-week-head")).toContainText("Mon");
    await expect(page.locator(".calendar-hours")).toContainText("7 AM");
    expect(errors).toEqual([]);
  });
});
