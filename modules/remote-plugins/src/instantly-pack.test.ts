import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import {
  effectiveHttpToolRiskTier,
  getBundledIntegrationPack,
  resolveExternalAppBaseUrl,
} from "@owneverything/contracts";
import { generateInboundHookToken } from "./external-apps.ts";
import type { ExternalToolExecutionContext } from "./external-tools.ts";
import {
  CAMPAIGN_ID,
  LEAD_EMAIL,
  LEAD_ID,
  addLeadsAlreadyThereResponse,
  addLeadsResponse,
  campaignAnalyticsResponse,
  emailBouncedWebhook,
  emailSentWebhook,
  leadInterestedWebhook,
  leadResponse,
  leadUnsubscribedWebhook,
  listCampaignsResponse,
  listLeadsResponse,
  replyReceivedWebhook,
} from "./fixtures/instantly.ts";
import {
  REPLAY_ORG_ID,
  createWebhookReplay,
  installPack,
  type ReplayLink,
} from "./fixtures/webhook-replay.ts";
import { executeHttpTool } from "./http-tools.ts";
import { clearOutboundSuppressionCache } from "./inbound-webhooks.ts";

/**
 * Replays the bundled Instantly pack against fixtures written from
 * Instantly's documentation (see `fixtures/instantly.ts`). The tools run
 * through `executeHttpTool` against a local server standing in for
 * `api.instantly.ai`; nothing here calls Instantly.
 */
const pack = getBundledIntegrationPack("instantly")!;
const tools = pack.outbound!.httpTools!;
const API_KEY = "instantly-test-key-000111222333";
const WEBHOOK_SECRET = "instantly-webhook-secret-444555666";
const CONTACT_ID = "7c1d2f0a-3f55-4f0e-9d0b-6f1f6a2b9c11";
const WEBHOOK_EVENTS = [
  "reply_received",
  "lead_interested",
  "email_bounced",
  "lead_unsubscribed",
];

interface Captured {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let server: http.Server;
let hostPort: string;
let captured: Captured | null = null;

/** The documented answer for each Instantly endpoint the pack calls. */
const routes: Record<string, unknown> = {
  "GET /api/v2/campaigns": listCampaignsResponse,
  "GET /api/v2/campaigns/analytics": campaignAnalyticsResponse,
  "POST /api/v2/leads/list": listLeadsResponse,
  "POST /api/v2/leads/add": addLeadsResponse,
  [`GET /api/v2/leads/${LEAD_ID}`]: leadResponse,
  [`PATCH /api/v2/leads/${LEAD_ID}`]: leadResponse,
  [`DELETE /api/v2/leads/${LEAD_ID}`]: leadResponse,
};

before(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = req.url ?? "/";
      captured = {
        method: req.method ?? "GET",
        url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      const answer = routes[`${req.method} ${url.split("?")[0]}`];
      res.writeHead(answer === undefined ? 404 : 200, {
        "content-type": "application/json",
      });
      res.end(JSON.stringify(answer ?? { error: "Not Found" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  hostPort = `127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
});

async function call(toolName: string, input: Record<string, unknown>) {
  const httpTool = tools.find((tool) => tool.name === toolName);
  assert.ok(httpTool, `The pack declares no tool named ${toolName}`);
  const appId = randomUUID();
  const context: ExternalToolExecutionContext = {
    organizationId: REPLAY_ORG_ID,
    appId,
    appSlug: pack.id,
    manifest: pack,
    baseUrl: `http://${hostPort}`,
    config: {},
    secrets: { apiKey: API_KEY, webhookSecret: WEBHOOK_SECRET },
    tool: {
      appId,
      appSlug: pack.id,
      appName: pack.name,
      toolName,
      canonicalName: `ext.${pack.id}.${toolName}`,
      mcpName: `ext_${pack.id}_${toolName}`,
      description: httpTool.description,
      source: "http",
      riskTier: effectiveHttpToolRiskTier(httpTool, pack.trustTier),
      defaultApproval: httpTool.defaultApproval ?? "auto",
      inputSchema: httpTool.inputSchema,
    },
    httpTool,
    input,
    actor: { kind: "user", id: "user-1" },
    correlationId: "corr-instantly-1",
  };
  captured = null;
  const outcome = await executeHttpTool({
    context,
    outboundOptions: { allowedPrivateHosts: [hostPort] },
  });
  assert.equal(
    outcome.outcome,
    "succeeded",
    outcome.outcome === "succeeded" ? "" : outcome.error,
  );
  assert.ok(captured, `${toolName} sent no request`);
  const request: Captured = captured;
  // Every call carries the API key as a bearer token, and never echoes it.
  assert.equal(request.headers["authorization"], `Bearer ${API_KEY}`);
  assert.ok(!JSON.stringify(outcome).includes(API_KEY));
  return {
    request,
    body: request.body ? (JSON.parse(request.body) as unknown) : undefined,
    result: outcome.outcome === "succeeded" ? outcome.result : undefined,
    externalLink:
      outcome.outcome === "succeeded" ? (outcome.externalLink ?? null) : null,
  };
}

test("Instantly: the pack is a curated bearer-key pack locked to api.instantly.ai with approval on every write", () => {
  assert.equal(pack.trustTier, "curated");
  assert.deepEqual(pack.connection.authInjection, {
    kind: "header",
    headerName: "Authorization",
    prefix: "Bearer ",
    secretKey: "apiKey",
  });
  // A workspace cannot point the key at another host.
  assert.equal(
    resolveExternalAppBaseUrl(pack, "https://elsewhere.example.test"),
    "https://api.instantly.ai",
  );

  const tiers = Object.fromEntries(
    tools.map((tool) => [
      tool.name,
      [
        effectiveHttpToolRiskTier(tool, pack.trustTier),
        tool.defaultApproval ?? "auto",
      ],
    ]),
  );
  assert.deepEqual(tiers, {
    list_campaigns: ["read", "auto"],
    get_campaign_analytics: ["read", "auto"],
    list_leads: ["read", "auto"],
    get_lead: ["read", "auto"],
    add_lead_to_campaign: ["external_effect", "always_approve"],
    update_lead: ["external_effect", "always_approve"],
    remove_lead: ["external_effect", "always_approve"],
  });

  // Listing leads is a POST: it stays a read only as an audited curated tool.
  const listLeads = tools.find((tool) => tool.name === "list_leads")!;
  assert.equal(listLeads.request.method, "POST");
  assert.equal(listLeads.verifiedRead, true);
  assert.equal(
    effectiveHttpToolRiskTier(listLeads, "custom", false),
    "external_effect",
  );

  // The nav link leaves the workspace; a `path` would render inside it.
  assert.deepEqual(pack.ui?.navLink, {
    label: "Instantly",
    urlTemplate: "https://app.instantly.ai",
  });
});

test("Instantly: read tools send the documented requests and project the documented responses", async () => {
  const campaigns = await call("list_campaigns", {
    search: "founders",
    status: 1,
    limit: 5,
  });
  assert.equal(campaigns.request.method, "GET");
  assert.equal(
    campaigns.request.url,
    "/api/v2/campaigns?search=founders&status=1&limit=5",
  );
  assert.equal(campaigns.request.body, "");
  assert.deepEqual(campaigns.result, {
    campaigns: listCampaignsResponse.items,
    nextStartingAfter: listCampaignsResponse.next_starting_after,
  });

  const analytics = await call("get_campaign_analytics", {
    campaignId: CAMPAIGN_ID,
    startDate: "2026-12-01",
    endDate: "2026-12-10",
  });
  assert.equal(analytics.request.method, "GET");
  assert.equal(
    analytics.request.url,
    `/api/v2/campaigns/analytics?id=${CAMPAIGN_ID}&start_date=2026-12-01&end_date=2026-12-10`,
  );
  assert.deepEqual(analytics.result, campaignAnalyticsResponse);

  // Unset filters are left out of the body, not sent empty.
  const leads = await call("list_leads", {
    campaignId: CAMPAIGN_ID,
    emails: [LEAD_EMAIL],
    limit: 25,
  });
  assert.equal(leads.request.method, "POST");
  assert.equal(leads.request.url, "/api/v2/leads/list");
  assert.match(String(leads.request.headers["content-type"]), /application\/json/);
  assert.deepEqual(leads.body, {
    campaign: CAMPAIGN_ID,
    contacts: [LEAD_EMAIL],
    limit: 25,
  });
  assert.deepEqual(leads.result, {
    leads: listLeadsResponse.items,
    nextStartingAfter: LEAD_ID,
  });

  const lead = await call("get_lead", { leadId: LEAD_ID });
  assert.equal(lead.request.method, "GET");
  assert.equal(lead.request.url, `/api/v2/leads/${LEAD_ID}`);
  assert.deepEqual(lead.result, {
    id: LEAD_ID,
    email: LEAD_EMAIL,
    firstName: "Grace",
    lastName: "Hopper",
    companyName: "Example Compilers",
    campaignId: CAMPAIGN_ID,
    status: 1,
    interestStatus: 1,
    emailOpenCount: 3,
    emailReplyCount: 1,
    emailClickCount: 0,
    lastContactedAt: "2026-12-08T08:00:00.000Z",
    lastReplyAt: "2026-12-09T16:20:00.000Z",
    customVariables: { firstName: "Grace", past_customer: true },
  });
});

test("Instantly: write tools send the documented requests, and adding a lead links it to the CRM contact by email", async () => {
  const added = await call("add_lead_to_campaign", {
    campaignId: CAMPAIGN_ID,
    email: LEAD_EMAIL,
    firstName: "Grace",
    companyName: "Example Compilers",
    personalization: "Loved your talk on compilers.",
    customVariables: { past_customer: true, seats: 40 },
    idempotencyKey: "contact-7c1d-campaign-01a2",
    contactId: CONTACT_ID,
  });
  assert.equal(added.request.method, "POST");
  assert.equal(added.request.url, "/api/v2/leads/add");
  assert.deepEqual(added.body, {
    campaign_id: CAMPAIGN_ID,
    idempotency_key: "contact-7c1d-campaign-01a2",
    leads: [
      {
        email: LEAD_EMAIL,
        first_name: "Grace",
        company_name: "Example Compilers",
        personalization: "Loved your talk on compilers.",
        custom_variables: { past_customer: true, seats: 40 },
      },
    ],
  });
  assert.deepEqual(added.result, {
    status: "success",
    leadId: LEAD_ID,
    leadsUploaded: 1,
    duplicatedLeads: 0,
    skippedCount: 0,
    inBlocklist: 0,
    invalidEmailCount: 0,
    remainingInPlan: 9993,
  });
  assert.deepEqual(added.externalLink, {
    module: "crm",
    recordType: "contact",
    recordId: CONTACT_ID,
    externalType: "lead",
    externalId: LEAD_EMAIL,
    title: `Instantly lead ${LEAD_EMAIL}: 1 added, 0 already in campaign`,
    status: "Submitted",
    badgeTone: "neutral",
    deepLinkUrl: null,
    metadata: { appSlug: "instantly", toolName: "add_lead_to_campaign" },
  });

  // Instantly answers 200 when it adds nothing. The card is still written,
  // and says so: a link cannot be made conditional on the response.
  routes["POST /api/v2/leads/add"] = addLeadsAlreadyThereResponse;
  const alreadyThere = await call("add_lead_to_campaign", {
    campaignId: CAMPAIGN_ID,
    email: LEAD_EMAIL,
    contactId: CONTACT_ID,
  });
  routes["POST /api/v2/leads/add"] = addLeadsResponse;
  assert.equal(
    (alreadyThere.result as { leadsUploaded: number }).leadsUploaded,
    0,
  );
  assert.equal(alreadyThere.externalLink?.status, "Submitted");
  assert.equal(
    alreadyThere.externalLink?.title,
    `Instantly lead ${LEAD_EMAIL}: 0 added, 1 already in campaign`,
  );

  // Without a contact there is nothing to link to.
  const unlinked = await call("add_lead_to_campaign", {
    campaignId: CAMPAIGN_ID,
    email: LEAD_EMAIL,
  });
  assert.equal(unlinked.externalLink, null);
  assert.deepEqual(unlinked.body, {
    campaign_id: CAMPAIGN_ID,
    leads: [{ email: LEAD_EMAIL }],
  });

  const updated = await call("update_lead", {
    leadId: LEAD_ID,
    personalization: "Following up on Thursday's call.",
    interestStatus: 2,
    customVariables: { seats: 55 },
  });
  assert.equal(updated.request.method, "PATCH");
  assert.equal(updated.request.url, `/api/v2/leads/${LEAD_ID}`);
  assert.deepEqual(updated.body, {
    personalization: "Following up on Thursday's call.",
    lt_interest_status: 2,
    custom_variables: { seats: 55 },
  });
  assert.equal(updated.externalLink, null);

  // The card is keyed on the email Instantly returns for the deleted lead,
  // not on anything the caller passes.
  const removed = await call("remove_lead", {
    leadId: LEAD_ID,
    contactId: CONTACT_ID,
  });
  assert.equal(removed.request.method, "DELETE");
  assert.equal(removed.request.url, `/api/v2/leads/${LEAD_ID}`);
  assert.equal(removed.request.body, "");
  assert.deepEqual(removed.result, {
    id: LEAD_ID,
    email: LEAD_EMAIL,
    campaignId: CAMPAIGN_ID,
  });
  assert.equal(removed.externalLink?.externalId, leadResponse.email);
  assert.equal(removed.externalLink?.recordId, CONTACT_ID);
  assert.equal(removed.externalLink?.status, "Removed");
  assert.equal(
    (await call("remove_lead", { leadId: LEAD_ID })).externalLink,
    null,
  );
});

/** Installs the pack and gives the contact the link the add-lead tool makes. */
async function replayWithLinkedLead() {
  clearOutboundSuppressionCache();
  const hookToken = generateInboundHookToken();
  const app = installPack({
    manifest: pack,
    hookToken,
    secrets: { apiKey: API_KEY, webhookSecret: WEBHOOK_SECRET },
    enabledWebhookEvents: WEBHOOK_EVENTS,
  });
  const { externalLink } = await call("add_lead_to_campaign", {
    campaignId: CAMPAIGN_ID,
    email: LEAD_EMAIL,
    contactId: CONTACT_ID,
  });
  assert.ok(externalLink);
  const link: ReplayLink = {
    organizationId: REPLAY_ORG_ID,
    externalAppId: app.id,
    externalType: externalLink.externalType,
    externalId: externalLink.externalId,
    module: externalLink.module,
    recordType: externalLink.recordType,
    recordId: externalLink.recordId,
    title: externalLink.title,
    status: externalLink.status ?? null,
    badgeTone: externalLink.badgeTone ?? "neutral",
    deepLinkUrl: externalLink.deepLinkUrl ?? null,
  };
  const harness = createWebhookReplay(app, [link]);
  return {
    link,
    published: harness.published,
    deliver: (
      payload: unknown,
      headers: Record<string, string> = {
        "x-instantly-webhook-secret": WEBHOOK_SECRET,
      },
    ) => harness.deliver(hookToken, payload, headers),
  };
}

test("Instantly: each webhook event updates the link the add-lead tool created and publishes its event", async () => {
  const { deliver, link, published } = await replayWithLinkedLead();
  assert.equal(link.status, "Submitted");

  const reply = await deliver(replyReceivedWebhook);
  assert.equal(reply.status, 202);
  assert.equal(reply.body["eventType"], "ext.instantly.reply_received");
  assert.equal(link.status, "Replied");
  assert.equal(link.badgeTone, "info");
  assert.equal(link.deepLinkUrl, replyReceivedWebhook.unibox_url);
  // Only the declared fields reach the event: no reply body, no lead data.
  assert.deepEqual(published[0]!.event.payload, {
    leadEmail: LEAD_EMAIL,
    campaignId: CAMPAIGN_ID,
    campaignName: "Q4 founders outreach",
    emailAccount: "ada@sender.example.test",
    occurredAt: "2026-12-09T16:20:00.000Z",
    replySubject: "Re: A quick question",
    replySnippet: "Thanks for reaching out. Could we talk on Thursday?",
    uniboxUrl: replyReceivedWebhook.unibox_url,
    step: 1,
    isFirst: true,
  });

  assert.equal((await deliver(leadInterestedWebhook)).status, 202);
  assert.equal(link.status, "Interested");
  assert.equal(link.badgeTone, "success");
  // An event without a conversation link keeps the one the reply set.
  assert.equal(link.deepLinkUrl, replyReceivedWebhook.unibox_url);

  assert.equal((await deliver(emailBouncedWebhook)).status, 202);
  assert.equal(link.status, "Bounced");
  assert.equal(link.badgeTone, "danger");
  assert.deepEqual(published[2]!.event.payload, {
    leadEmail: LEAD_EMAIL,
    campaignId: CAMPAIGN_ID,
    campaignName: "Q4 founders outreach",
    emailAccount: "ada@sender.example.test",
    occurredAt: "2026-12-10T08:00:03.000Z",
    bounceType: "hard",
    bounceReason: "invalid_recipient",
  });

  assert.equal((await deliver(leadUnsubscribedWebhook)).status, 202);
  assert.equal(link.status, "Unsubscribed");
  assert.equal(link.badgeTone, "warning");

  assert.deepEqual(
    published.map((p) => p.event.type),
    WEBHOOK_EVENTS.map((slug) => `ext.instantly.${slug}`),
  );
  // The card stays on the contact it was created on.
  assert.equal(link.recordId, CONTACT_ID);
  assert.equal(
    link.title,
    `Instantly lead ${LEAD_EMAIL}: 1 added, 0 already in campaign`,
  );
});

test("Instantly: a weaker event never overwrites a stronger status, and is still published", async () => {
  const at = (timestamp: string) => ({ timestamp });

  // Reply, interested, then a second reply: the card stays Interested.
  const interested = await replayWithLinkedLead();
  await interested.deliver(replyReceivedWebhook);
  await interested.deliver(leadInterestedWebhook);
  const laterReply = await interested.deliver({
    ...replyReceivedWebhook,
    ...at("2026-12-09T18:00:00.000Z"),
  });
  assert.equal(laterReply.body["status"], "accepted");
  assert.equal(interested.link.status, "Interested");
  assert.equal(interested.link.badgeTone, "success");
  assert.equal(interested.published.length, 3);

  // After a bounce, a reply or an interest mark leaves the card Bounced; an
  // unsubscribe still replaces it.
  const bounced = await replayWithLinkedLead();
  await bounced.deliver(emailBouncedWebhook);
  await bounced.deliver({ ...replyReceivedWebhook, ...at("2026-12-10T09:00:00.000Z") });
  await bounced.deliver({ ...leadInterestedWebhook, ...at("2026-12-10T09:01:00.000Z") });
  assert.equal(bounced.link.status, "Bounced");
  assert.equal(bounced.link.deepLinkUrl, null);
  await bounced.deliver(leadUnsubscribedWebhook);
  assert.equal(bounced.link.status, "Unsubscribed");

  // Nothing replaces Unsubscribed: the do-not-contact signal stays.
  const unsubscribed = await replayWithLinkedLead();
  await unsubscribed.deliver(leadUnsubscribedWebhook);
  await unsubscribed.deliver({ ...replyReceivedWebhook, ...at("2026-12-11T08:00:00.000Z") });
  await unsubscribed.deliver({ ...leadInterestedWebhook, ...at("2026-12-11T08:01:00.000Z") });
  await unsubscribed.deliver({ ...emailBouncedWebhook, ...at("2026-12-11T08:02:00.000Z") });
  assert.equal(unsubscribed.link.status, "Unsubscribed");
  assert.equal(unsubscribed.link.badgeTone, "warning");
  assert.deepEqual(
    unsubscribed.published.map((p) => p.event.type),
    [
      "ext.instantly.lead_unsubscribed",
      "ext.instantly.reply_received",
      "ext.instantly.lead_interested",
      "ext.instantly.email_bounced",
    ],
  );
});

test("Instantly: the card is matched on the exact email address, so another capitalisation updates nothing", async () => {
  const { deliver, link, published } = await replayWithLinkedLead();
  assert.equal(link.externalId, LEAD_EMAIL);

  // The link key is trimmed but never lower-cased, on either side.
  const otherCase = await deliver({
    ...replyReceivedWebhook,
    lead_email: "Grace@Example.test",
  });
  assert.equal(otherCase.status, 202);
  assert.equal(otherCase.body["status"], "accepted");
  assert.deepEqual(
    (published[0]!.event.payload as { leadEmail: string }).leadEmail,
    "Grace@Example.test",
  );
  assert.equal(link.status, "Submitted", "the event is published; the card is not found");

  const padded = await deliver({
    ...replyReceivedWebhook,
    timestamp: "2026-12-09T16:21:00.000Z",
    lead_email: ` ${LEAD_EMAIL} `,
  });
  assert.equal(padded.body["status"], "accepted");
  assert.equal(link.status, "Replied", "surrounding space is trimmed");
});

test("Instantly: a delivery without the right secret header is refused", async () => {
  const { deliver, link, published } = await replayWithLinkedLead();

  for (const headers of [
    {},
    { "x-instantly-webhook-secret": "not-the-secret" },
    { authorization: `Bearer ${WEBHOOK_SECRET}` },
  ]) {
    const refused = await deliver(replyReceivedWebhook, headers);
    assert.equal(refused.status, 401);
    assert.deepEqual(refused.body, {
      status: "error",
      error: "Invalid webhook signature",
    });
  }
  assert.equal(published.length, 0);
  assert.equal(link.status, "Submitted");
});

test("Instantly: with no event id, different events are both applied and the same bytes are one delivery", async () => {
  const { deliver, link, published } = await replayWithLinkedLead();

  // Two different events about one lead in the same instant: both are
  // accepted, both are published, and both reach the card.
  const sameInstant = "2026-12-09T16:20:00.000Z";
  const reply = await deliver({ ...replyReceivedWebhook, timestamp: sameInstant });
  assert.equal(reply.status, 202);
  assert.equal(reply.body["status"], "accepted");
  assert.equal(link.status, "Replied");
  const interested = await deliver({
    ...leadInterestedWebhook,
    timestamp: sameInstant,
  });
  assert.equal(interested.status, 202);
  assert.equal(interested.body["status"], "accepted");
  assert.equal(link.status, "Interested");
  assert.notEqual(reply.body["deliveryKey"], interested.body["deliveryKey"]);
  assert.deepEqual(
    published.map((p) => [p.event.type, p.event.aggregateId]),
    [
      ["ext.instantly.reply_received", reply.body["deliveryKey"]],
      ["ext.instantly.lead_interested", interested.body["deliveryKey"]],
    ],
  );

  // A second reply from the same lead is a new event, not a duplicate.
  const secondReply = await deliver({
    ...replyReceivedWebhook,
    timestamp: "2026-12-09T17:45:10.000Z",
    reply_text_snippet: "Thursday at 10 works.",
    is_first: false,
  });
  assert.equal(secondReply.body["status"], "accepted");
  assert.equal(published.length, 3);
  assert.equal(
    (published[2]!.event.payload as { replySnippet: string }).replySnippet,
    "Thursday at 10 works.",
  );

  // The same payload delivered again is dropped: nothing published, nothing
  // applied.
  const redelivered = await deliver({
    ...leadInterestedWebhook,
    timestamp: sameInstant,
  });
  assert.equal(redelivered.status, 200);
  assert.deepEqual(redelivered.body, {
    status: "duplicate",
    deliveryKey: interested.body["deliveryKey"],
  });
  assert.equal(published.length, 3);
  assert.equal(link.status, "Interested");

  // The pack names a field Instantly does not send, so the key is always the
  // hash of the raw body.
  assert.equal(pack.inbound!.webhooks![0]!.deliveryIdPath, "_none");
});

test("Instantly: events the pack does not declare, or the owner has not enabled, publish nothing", async () => {
  const { deliver, published } = await replayWithLinkedLead();
  const undeclared = await deliver(emailSentWebhook);
  assert.equal(undeclared.status, 202);
  assert.deepEqual(undeclared.body, { status: "ignored", reason: "unknown_event" });

  clearOutboundSuppressionCache();
  const hookToken = generateInboundHookToken();
  const app = installPack({
    manifest: pack,
    hookToken,
    secrets: { webhookSecret: WEBHOOK_SECRET },
    enabledWebhookEvents: ["lead_interested"],
  });
  const quiet = createWebhookReplay(app);
  const notEnabled = await quiet.deliver(hookToken, replyReceivedWebhook, {
    "x-instantly-webhook-secret": WEBHOOK_SECRET,
  });
  assert.deepEqual(notEnabled.body, {
    status: "ignored",
    reason: "event_not_enabled",
  });
  assert.equal(published.length + quiet.published.length, 0);
});
