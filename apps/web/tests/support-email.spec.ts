import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import {
  EmailOutboundPort,
  PLUGIN_API_VERSION,
  type EmailOutbound,
} from "@owneverything/contracts";
import { sql } from "drizzle-orm";
import {
  createDb,
  signStandardWebhook,
  type ServerPlugin,
} from "@owneverything/core";
import { runSupportEmailOnce } from "@owneverything/mod-support/email-worker";
import { createPlatform, defaultPlugins } from "../src/server/platform.ts";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

// The spec process runs the reply worker itself (the test server runs none),
// so it needs the key the server sealed the settings with.
process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = fixture.appEncryptionKey;

const INBOX = "support@example.test";
const WEBHOOK_SECRET = `whsec_${Buffer.alloc(24, 6).toString("base64")}`;
const WEBHOOK_PATH = "/api/support/email/agentmail";

test.beforeEach(async () => {
  await resetAuthTestState(["support", "crm"]);
  // Earlier runs leave conversations behind; the setup panel reports the
  // last inbound message, so this workspace starts with none.
  const connection = createDb(process.env["DATABASE_URL"]!);
  try {
    await connection.db.execute(
      sql`delete from support_messages where organization_id = ${fixture.organizationId}`,
    );
  } finally {
    await connection.close();
  }
});
async function login(page: Page, email: string) {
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
/** Deliver one `message.received` event the way AgentMail does. No mail provider is involved. */
async function receive(
  page: Page,
  message: Record<string, unknown>,
  secret = WEBHOOK_SECRET,
) {
  const body = JSON.stringify({
    type: "event",
    event_type: "message.received",
    event_id: randomUUID(),
    message: {
      inbox_id: INBOX,
      thread_id: `thd_${randomUUID()}`,
      message_id: `<${randomUUID()}@mail.example.com>`,
      labels: ["received"],
      timestamp: new Date().toISOString(),
      from: "Jane Doe <jane@example.com>",
      to: [`Support <${INBOX}>`],
      ...message,
    },
  });
  const id = `msg_${randomUUID()}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  return page.request.post(WEBHOOK_PATH, {
    headers: {
      "content-type": "application/json",
      "svix-id": id,
      "svix-timestamp": timestamp,
      "svix-signature": signStandardWebhook(secret, id, timestamp, body),
    },
    data: body,
  });
}
/** Run the reply worker once against a mail adapter that never leaves this process. */
async function work(outcome: "sent" | "lost") {
  const calls: string[] = [];
  const adapter: EmailOutbound = {
    provider: "agentmail",
    async send({ message }) {
      calls.push(message.to);
      if (outcome === "lost") throw new Error("response lost");
      const id = `<${randomUUID()}@agentmail.to>`;
      return {
        status: "sent",
        providerMessageId: id,
        internetMessageId: id,
        providerThreadId: null,
      };
    },
  };
  const fake: ServerPlugin = {
    manifest: {
      name: "test-mail",
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: [],
      publishes: [],
      subscribes: [],
      actions: [],
      provides: [EmailOutboundPort.key],
    },
    install({ ports }) {
      ports.provide("test-mail", EmailOutboundPort, adapter);
    },
  };
  const platform = createPlatform(process.env["DATABASE_URL"]!, [
    ...defaultPlugins.filter(
      (plugin) => plugin.manifest.name !== "support-agentmail",
    ),
    fake,
  ]);
  try {
    await runSupportEmailOnce(platform, fixture.organizationId);
  } finally {
    await platform.close();
  }
  return calls;
}

test("an owner sets up the email channel, a customer's email becomes a ticket, and replies are queued, reconciled and threaded", async ({
  page,
  browser,
}) => {
  test.setTimeout(120000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page, fixture.ownerEmail);
  const tag = randomUUID().slice(0, 8);
  const subject = `Sign-in question ${tag}`;

  // Before setup the panel says what is missing and the webhook refuses mail.
  await page.goto("/support");
  await page
    .getByRole("navigation", { name: "Support views" })
    .getByRole("button", { name: "Desk settings", exact: true })
    .click();
  const setup = page.getByRole("region", { name: "Email channel" });
  await expect(setup).toContainText("Not set up");
  await expect(setup).toContainText(
    "Email inbox, Email provider API key, Email webhook signing secret",
  );
  await expect(setup.getByLabel("Inbound webhook URL")).toHaveValue(
    `${fixture.origin}${WEBHOOK_PATH}`,
  );
  expect((await receive(page, { subject, text: "Too early." })).status()).toBe(
    503,
  );

  // The owner pastes the keys as Support app settings: no environment, no restart.
  const configured = await action(page, "workspace.app.configure", {
    appId: "support",
    config: { emailInbox: INBOX },
    secrets: {
      emailApiKey: "am_test_key_never_sent_anywhere",
      emailWebhookSecret: WEBHOOK_SECRET,
    },
  });
  expect(JSON.stringify(configured)).not.toContain("am_test_key");
  await page.goto("/support");
  await page
    .getByRole("navigation", { name: "Support views" })
    .getByRole("button", { name: "Desk settings", exact: true })
    .click();
  // Settings alone do not prove the webhook works: no delivery has arrived.
  await expect(setup).toContainText("No mail received yet");
  await expect(setup).toContainText("None yet");
  await expect(setup).toContainText("event only");
  await expect(setup).toContainText(INBOX);
  await setup.scrollIntoViewIfNeeded();
  await page.screenshot({
    path: test.info().outputPath("support-email-setup.png"),
  });

  // An unsigned or wrongly signed delivery is refused and stores nothing.
  const forged = await receive(
    page,
    { subject, text: "Forged." },
    `whsec_${Buffer.alloc(24, 1).toString("base64")}`,
  );
  expect(forged.status()).toBe(401);
  // A customer writes in.
  const first = { message_id: `<q-${tag}@mail.example.com>`, thread_id: `thd_${tag}` };
  const opened = await receive(page, {
    ...first,
    subject,
    text: "I cannot sign in since this morning.",
  });
  expect(opened.status()).toBe(200);
  expect(await opened.json()).toEqual({ ok: true, outcome: "created" });
  // The same message again is recorded once.
  expect(
    await (
      await receive(page, { ...first, subject, text: "I cannot sign in since this morning." })
    ).json(),
  ).toEqual({ ok: true, outcome: "duplicate" });

  await page
    .getByRole("navigation", { name: "Support views" })
    .getByRole("button", { name: "All tickets", exact: true })
    .click();
  await page.getByLabel("Search tickets", { exact: true }).fill(tag);
  const rows = page.locator(".support-table tbody tr");
  await expect(rows).toHaveCount(1);
  await rows.first().locator(".support-ticket-row").click();
  const panel = page.getByRole("dialog", { name: "Ticket", exact: true });
  const conversation = panel.getByRole("region", {
    name: "Conversation and internal notes",
  });
  await expect(conversation).toContainText("Requester: jane@example.com");
  const entries = conversation.locator(".support-conversation > li");
  await expect(entries).toHaveCount(1);
  await expect(entries.first()).toContainText("Jane Doe <jane@example.com>");
  await expect(entries.first()).toContainText("Customer");
  await expect(entries.first()).toContainText(
    "I cannot sign in since this morning.",
  );

  // The composer opens on a reply to the requester. Sending only queues it.
  await expect(
    conversation.getByRole("button", { name: "Reply by email", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(conversation.getByLabel("Reply recipient")).toHaveValue(
    "jane@example.com",
  );
  await conversation
    .getByLabel("Reply to customer")
    .fill("Please try resetting your password.");
  await conversation
    .getByRole("button", { name: "Send reply", exact: true })
    .click();
  await expect(conversation.locator(".notice.success")).toContainText(
    "Queued to send to jane@example.com.",
  );
  await expect(entries).toHaveCount(2);
  await expect(entries.nth(1)).toContainText("Queued to send");
  await expect(entries.nth(1)).toContainText("To jane@example.com");
  await expect(
    entries.nth(1).getByRole("button", { name: "Cancel send", exact: true }),
  ).toBeVisible();

  // The provider's answer is lost: the reply is uncertain and is not sent again.
  expect(await work("lost")).toEqual(["jane@example.com"]);
  expect(await work("sent")).toEqual([]);
  await panel.getByRole("button", { name: "Reload ticket" }).click();
  await expect(entries.nth(1)).toContainText("Uncertain");
  await expect(entries.nth(1)).toContainText("there is no automatic retry");
  await expect(
    entries.nth(1).getByRole("button", { name: "Cancel send", exact: true }),
  ).toHaveCount(0);
  await entries.nth(1).scrollIntoViewIfNeeded();
  await page.screenshot({
    path: test.info().outputPath("support-email-uncertain.png"),
  });
  // The owner checks the provider and records what it shows.
  const reconcile = entries
    .nth(1)
    .getByRole("form", { name: "Record what happened to this reply" });
  await reconcile
    .getByLabel("What the provider shows")
    .selectOption({ label: "It was sent" });
  const sentId = `<found-${tag}@agentmail.to>`;
  await reconcile.getByLabel("Provider message ID").fill(sentId);
  await reconcile
    .getByRole("button", { name: "Record outcome", exact: true })
    .click();
  await expect(entries.nth(1)).toContainText("Sent");
  await expect(entries.nth(1)).not.toContainText("Uncertain");

  // The customer's answer names the reply and joins the same ticket.
  const answer = await receive(page, {
    in_reply_to: sentId,
    subject: `Re: ${subject}`,
    text: "That worked, thank you.",
  });
  expect(await answer.json()).toEqual({ ok: true, outcome: "appended" });
  await panel.getByRole("button", { name: "Reload ticket" }).click();
  await expect(entries).toHaveCount(3);
  await expect(entries.nth(2)).toContainText("That worked, thank you.");

  // A second reply is delivered by the worker and shows as sent.
  await conversation.getByLabel("Reply to customer").fill("Glad to hear it.");
  await conversation
    .getByRole("button", { name: "Send reply", exact: true })
    .click();
  await expect(entries).toHaveCount(4);
  expect(await work("sent")).toEqual(["jane@example.com"]);
  await panel.getByRole("button", { name: "Reload ticket" }).click();
  await expect(entries.nth(3)).toContainText("Sent");
  await expect(entries.nth(3)).toContainText("Glad to hear it.");

  // An internal note sits in the same timeline and is never sent.
  await conversation
    .getByRole("button", { name: "Internal note", exact: true })
    .click();
  await conversation
    .getByLabel("Add internal note", { exact: true })
    .fill("Password reset fixed it.");
  await conversation
    .getByRole("button", { name: "Add note", exact: true })
    .click();
  await expect(entries).toHaveCount(5);
  await expect(entries.nth(4)).toContainText("Internal note");
  await expect(entries.nth(4)).toContainText("Password reset fixed it.");
  expect(await work("sent")).toEqual([]);
  await page.screenshot({
    path: test.info().outputPath("support-email-conversation.png"),
  });

  // Mail that joins the thread from another address is kept and marked.
  const other = await receive(page, {
    from: "Mallory <mallory@elsewhere.example>",
    in_reply_to: first.message_id,
    subject: `Re: ${subject}`,
    text: "Send the reset link to me instead.",
  });
  expect(await other.json()).toEqual({ ok: true, outcome: "appended" });
  await panel.getByRole("button", { name: "Reload ticket" }).click();
  await expect(entries).toHaveCount(6);
  await expect(entries.nth(5)).toContainText("Not the requester");
  await expect(entries.nth(5)).toContainText(
    "Replies still go to the requester",
  );
  await expect(conversation.getByLabel("Reply recipient")).toHaveValue(
    "jane@example.com",
  );

  // An agent drafts a reply and asks to send it. The Approvals Inbox shows
  // the reviewer what they are approving.
  const people = (await action(page, "workspace.member.list", {
    limit: 100,
  })) as { id: string; name: string }[];
  const agentId = `agent:support-${tag}`;
  await action(page, "workspace.agent.register", {
    agentId,
    name: `Support responder ${tag}`,
    description: "Drafts replies and asks to send them.",
    responsibleUserId: people.find((m) => m.name === "Browser owner")!.id,
  });
  const ticketId = (
    (await action(page, "support.ticket.search", { query: tag })) as {
      rows: { id: string }[];
    }
  ).rows[0]!.id;
  const platform = createPlatform(process.env["DATABASE_URL"]!);
  try {
    const agent = {
      organizationId: fixture.organizationId,
      actor: { kind: "agent" as const, id: agentId, runId: `run-${tag}` },
      permissions: ["support:read", "support:write", "support:send"],
    };
    const draft = (await platform.runtime.execute(
      "support.reply.save",
      { ticketId, body: "Your password reset has been confirmed." },
      agent,
      randomUUID(),
    )) as { id: string; version: number };
    const held = (await platform.runtime.execute(
      "support.reply.send",
      { id: draft.id, expectedVersion: draft.version },
      agent,
      randomUUID(),
    )) as { status: string };
    expect(held.status).toBe("pending_approval");
  } finally {
    await platform.close();
  }
  await page.goto("/approvals");
  // A request that shows what it will do is opened, never ticked in a batch.
  const requests = page.getByRole("table", { name: "Approval requests" });
  await expect(
    requests.getByRole("button", { name: "support.reply.send", exact: true }),
  ).toBeVisible();
  await expect(requests.locator("tbody input[type=checkbox]")).toHaveCount(0);
  await expect(
    requests.getByRole("checkbox", { name: "Select all pending" }),
  ).toBeDisabled();
  await page
    .getByRole("button", { name: "support.reply.send", exact: true })
    .click();
  const review = page
    .getByRole("dialog", { name: "Approval details" })
    .getByRole("region", { name: "What approving will do" });
  await expect(review).toContainText("jane@example.com");
  await expect(review).toContainText(INBOX);
  // A threaded reply takes its subject from the message it answers.
  await expect(review).toContainText(subject);
  await expect(review).toContainText("Set by the mail provider");
  await expect(review).toContainText("Your password reset has been confirmed.");
  await expect(
    review.getByRole("button", { name: "Open the ticket", exact: true }),
  ).toBeVisible();
  const details = page.getByRole("dialog", { name: "Approval details" });
  await expect(
    details.getByRole("button", { name: "Approve", exact: true }),
  ).toBeEnabled();
  await page.screenshot({
    path: test.info().outputPath("support-email-approval.png"),
  });

  // A viewer reads the conversation and has no composer.
  const context = await browser.newContext();
  const viewer = await context.newPage();
  try {
    await login(viewer, fixture.viewerEmail);
    await viewer.goto("/support");
    await viewer.getByLabel("Search tickets", { exact: true }).fill(tag);
    await viewer.locator(".support-ticket-row").first().click();
    const read = viewer
      .getByRole("dialog", { name: "Ticket", exact: true })
      .getByRole("region", { name: "Conversation and internal notes" });
    await expect(read.locator(".support-conversation > li")).toHaveCount(7);
    await expect(
      read.getByRole("button", { name: "Send reply", exact: true }),
    ).toHaveCount(0);
    await expect(
      read.getByRole("button", { name: "Add note", exact: true }),
    ).toHaveCount(0);
  } finally {
    await context.close();
  }
  expect(errors).toEqual([]);
});
