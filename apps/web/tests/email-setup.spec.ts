import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { sql } from "drizzle-orm";
import { createDb, signStandardWebhook } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

/*
 * The email setup card (ADR 0089) in a real browser: connect a provider with
 * one key, choose a discovered inbox, wire Inbox and Outbound in one step and
 * see the webhook become active. The provider is a local stand-in listening
 * where the test server's `OWNEVERYTHING_AGENTMAIL_API_URL` points; nothing
 * reaches AgentMail.
 */

const PROVIDER_PORT = Number(fixture.port) + 400;
const INBOX = "alex@out1.example.test";
const SECRET = `whsec_${Buffer.alloc(24, 5).toString("base64")}`;
let provider: Server;
let keysSeen: (string | undefined)[] = [];

test.beforeAll(async () => {
  provider = createServer((request, response) => {
    keysSeen.push(request.headers.authorization);
    const path = (request.url ?? "").split("?")[0];
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.headers.authorization !== "Bearer am_browser_test_key")
      return json(401, { name: "Unauthorized", message: "nope" });
    if (path === "/v0/inboxes")
      return json(200, {
        count: 2,
        inboxes: [
          { inbox_id: INBOX, email: INBOX, display_name: "Alex" },
          { inbox_id: "team@out1.example.test", email: "team@out1.example.test" },
        ],
      });
    if (path === "/v0/domains")
      return json(200, {
        count: 1,
        domains: [{ domain_id: "dom_1", domain: "out1.example.test" }],
      });
    if (path === "/v0/domains/dom_1")
      return json(200, { status: "VERIFIED", records: [] });
    return json(404, {});
  });
  await new Promise<void>((resolve) =>
    provider.listen(PROVIDER_PORT, "127.0.0.1", resolve),
  );
});
test.afterAll(
  () => new Promise<void>((resolve) => provider.close(() => resolve())),
);

test.beforeEach(async () => {
  keysSeen = [];
  await resetAuthTestState(["outbound", "inbox", "crm"]);
  const connection = createDb(process.env["DATABASE_URL"]!);
  try {
    for (const statement of [
      sql`delete from workspace_email_connections where organization_id = ${fixture.organizationId}`,
      sql`delete from outbound_mailboxes where organization_id = ${fixture.organizationId} and from_address = ${INBOX}`,
      sql`delete from email_senders where organization_id = ${fixture.organizationId} and from_address = ${INBOX}`,
      sql`delete from inbox_mailboxes where organization_id = ${fixture.organizationId} and email = ${INBOX}`,
    ])
      await connection.db.execute(statement);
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

test("an owner connects a provider once and wires a mailbox for Inbox and Outbound from one card", async ({
  page,
}) => {
  await login(page, fixture.ownerEmail);
  await page.goto("/outbound");
  await page.getByRole("button", { name: "Mailboxes", exact: true }).click();

  const card = page.getByRole("region", { name: "Email connection" });
  const status = card.getByRole("list", { name: "Email setup status" });
  await expect(status).toContainText("No provider connected");

  // A refused key says so and stores nothing.
  await card.getByLabel("AgentMail API key").fill("am_wrong_key_000");
  await card.getByRole("button", { name: "Connect AgentMail" }).click();
  await expect(card.getByRole("alert")).toContainText(
    "did not accept this API key",
  );
  await expect(status).toContainText("No provider connected");

  // One key. The inboxes it can see are offered; none is typed.
  await card.getByLabel("AgentMail API key").fill("am_browser_test_key");
  await card.getByRole("button", { name: "Connect AgentMail" }).click();
  await expect(status).toContainText("Provider connected");
  await expect(status).toContainText("Webhook not set up");
  const chooser = card.getByRole("combobox", { name: "Mailbox" });
  await expect(chooser).toHaveValue(INBOX);
  await expect(chooser.getByRole("option")).toHaveText([
    `${INBOX} (Alex)`,
    "team@out1.example.test",
    "Type an address…",
  ]);
  await expect(card).toContainText(
    "AgentMail reports out1.example.test as verified.",
  );
  // The key is not on the page, in a field or anywhere else.
  await expect(page.locator("body")).not.toContainText("am_browser_test_key");
  await expect(card.getByLabel("AgentMail API key")).toHaveCount(0);

  // This installation is served over plain HTTP on a loopback address, so
  // the server cannot register the webhook itself. The card says so, opens
  // the manual steps, and does not move mail to the connection before the
  // webhook exists: Inbox waits, and Outbound says what would be missing.
  const inbox = card.getByRole("checkbox", { name: /Receive replies in Inbox/ });
  const outbound = card.getByRole("checkbox", {
    name: /Outbound 1:1 sequences/,
  });
  await expect(inbox).toBeDisabled();
  await expect(inbox).not.toBeChecked();
  await expect(card).toContainText("Set up the webhook first");
  await expect(card).toContainText("cannot reach this address");
  const connections = (await action(
    page,
    "workspace.email.connection.list",
    {},
  )) as { id: string }[];
  const connectionId = connections[0]!.id;
  const hookUrl = await card.getByLabel("Webhook URL").inputValue();
  expect(hookUrl).toBe(
    `${fixture.origin}/webhooks/email/agentmail/${connectionId}`,
  );
  await card.getByLabel("Webhook signing secret").fill("not-a-secret");
  await card.getByRole("button", { name: "Save secret" }).click();
  await expect(card.getByRole("alert").first()).toBeVisible();
  await card.getByLabel("Webhook signing secret").fill(SECRET);
  await card.getByRole("button", { name: "Save secret" }).click();
  await expect(status).toContainText("Webhook registered");
  await expect(page.locator("body")).not.toContainText(SECRET);

  // Both uses are now offered, ticked, and wired by one button.
  await expect(inbox).toBeChecked();
  await expect(outbound).toBeChecked();
  await card.getByRole("button", { name: "Set up mailbox" }).click();
  await expect(card.getByText("Everything you selected is set up.")).toBeVisible({
    timeout: 30_000,
  });
  await expect(inbox).toBeDisabled();
  await expect(outbound).toBeDisabled();
  await expect(card.getByText("On", { exact: true })).toHaveCount(2);
  // The DNS preflight ran; this domain has no records, and the card says so
  // and offers to run it again.
  await expect(status).toContainText(/DNS (failing|not verified)/);
  await expect(card.getByRole("button", { name: "Verify DNS" })).toBeVisible();

  // The page the card sits on shows the mailbox it created.
  const row = page.getByRole("row").filter({ hasText: INBOX }).first();
  await expect(row).toContainText("agentmail · email connection");

  // Server side: linked rows, and no copy of the key on either.
  const boxes = (await action(page, "outbound.mailbox.list", {})) as {
    fromAddress: string;
    emailConnectionId: string | null;
    hasApiKey: boolean;
  }[];
  const box = boxes.find((entry) => entry.fromAddress === INBOX)!;
  expect(box.emailConnectionId).toBe(connectionId);
  expect(box.hasApiKey).toBe(false);
  const setup = (await action(page, "inbox.setup.get", {})) as {
    mailboxes: {
      email: string | null;
      emailConnectionId: string | null;
      hasApiKey: boolean;
      hasWebhookSecret: boolean;
    }[];
  };
  const mailbox = setup.mailboxes.find((entry) => entry.email === INBOX)!;
  expect(mailbox.emailConnectionId).toBe(connectionId);
  expect(mailbox.hasApiKey).toBe(false);
  expect(mailbox.hasWebhookSecret).toBe(false);

  // "Active" is earned by a correctly signed delivery, not by saving a secret.
  const body = JSON.stringify({
    type: "event",
    event_type: "message.received",
    event_id: randomUUID(),
    message: {
      inbox_id: "team@out1.example.test",
      thread_id: "thd_1",
      message_id: `<${randomUUID()}@mail.example.com>`,
      timestamp: new Date().toISOString(),
      from: "Jane Doe <jane@example.com>",
      to: ["team@out1.example.test"],
      subject: "Hello",
      text: "Hi",
    },
  });
  const id = `msg_${randomUUID()}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const forged = await page.request.post(new URL(hookUrl).pathname, {
    headers: {
      "content-type": "application/json",
      "svix-id": id,
      "svix-timestamp": timestamp,
      "svix-signature": "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    },
    data: body,
  });
  expect(forged.status()).toBe(401);
  const delivered = await page.request.post(new URL(hookUrl).pathname, {
    headers: {
      "content-type": "application/json",
      "svix-id": id,
      "svix-timestamp": timestamp,
      "svix-signature": signStandardWebhook(SECRET, id, timestamp, body),
    },
    data: body,
  });
  expect(delivered.status()).toBe(200);

  // Inbox shows the same card and the same state, without asking for anything.
  await page.goto("/inbox");
  await page.getByRole("button", { name: "Connections", exact: true }).click();
  const inboxCard = page.getByRole("region", { name: "Email connection" });
  await expect(
    inboxCard.getByRole("list", { name: "Email setup status" }),
  ).toContainText("Webhook active");
  await expect(
    inboxCard.getByRole("checkbox", { name: /Receive replies in Inbox/ }),
  ).toBeChecked();
  await expect(inboxCard.getByText("On", { exact: true })).toHaveCount(2);
  await expect(inboxCard.getByLabel("AgentMail API key")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: INBOX, exact: true }),
  ).toBeVisible();
  await expect(page.locator("body")).toContainText(
    "Receives and sends through the workspace email connection.",
  );

  // Every provider call carried the key the owner pasted, and only to the
  // configured provider.
  expect(keysSeen.length).toBeGreaterThan(0);
  expect(
    keysSeen.every((key) =>
      ["Bearer am_browser_test_key", "Bearer am_wrong_key_000"].includes(
        key ?? "",
      ),
    ),
  ).toBe(true);
});

test("a member who is not an owner sees the state and cannot change it", async ({
  page,
}) => {
  await login(page, fixture.ownerEmail);
  await action(page, "workspace.email.connection.connect", {
    provider: "agentmail",
    apiKey: "am_browser_test_key",
  });
  await page.context().clearCookies();
  await login(page, fixture.editorEmail);
  await page.goto("/outbound");
  await page.getByRole("button", { name: "Mailboxes", exact: true }).click();
  const card = page.getByRole("region", { name: "Email connection" });
  await expect(
    card.getByRole("list", { name: "Email setup status" }),
  ).toContainText("Provider connected");
  await expect(card).toContainText("A workspace owner manages this connection");
  await expect(card.getByLabel("AgentMail API key")).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Set up mailbox" })).toHaveCount(0);
  await expect(card.getByText("Manual webhook setup")).toHaveCount(0);
  // The inboxes the key can see are an owner's to read.
  await expect(card).not.toContainText(INBOX);
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: {
      action: "workspace.email.connection.connect",
      input: { provider: "agentmail", apiKey: "am_browser_test_key" },
      idempotencyKey: randomUUID(),
    },
  });
  expect(response.ok()).toBe(false);
});
