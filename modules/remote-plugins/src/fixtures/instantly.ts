/**
 * Instantly API v2 and webhook fixtures for `instantly-pack.test.ts`.
 *
 * Every shape here is written from Instantly's published documentation, and
 * the page is cited beside each fixture. Each API page embeds the endpoint's
 * OpenAPI schema; append `.md` to the URL to read it as text. The request
 * fields the pack sends are listed with the page that defines them. The
 * values are invented. Nothing was recorded from, or checked against, a live
 * Instantly account.
 */

export const CAMPAIGN_ID = "01a2608e-5a92-7d29-85c8-b69200304636";
export const LEAD_ID = "01a2608e-17d9-7564-b879-4e595f29a30b";
export const LEAD_EMAIL = "grace@example.test";
const WORKSPACE_ID = "01a2608e-10f7-79a8-91fe-b58f6ddb4bef";

/**
 * `GET /api/v2/campaigns` answers `{ items, next_starting_after }`.
 * Query parameters the pack sends: `search`, `status`, `limit`,
 * `starting_after`.
 * https://developer.instantly.ai/api-reference/campaign/list-campaign
 */
export const listCampaignsResponse = {
  items: [
    {
      id: CAMPAIGN_ID,
      name: "Q4 founders outreach",
      status: 1,
      campaign_schedule: { schedules: [] },
      timestamp_created: "2026-11-02T09:00:00.000Z",
      timestamp_updated: "2026-12-01T09:00:00.000Z",
    },
  ],
  next_starting_after: "01a2608e-5a92-7d29-85c8-b69200304700",
};

/**
 * `GET /api/v2/campaigns/analytics` answers a top-level array, one entry per
 * campaign. Query parameters the pack sends: `id`, `start_date`, `end_date`.
 * https://developer.instantly.ai/api-reference/campaign/get-campaigns-analytics
 */
export const campaignAnalyticsResponse = [
  {
    campaign_name: "Q4 founders outreach",
    campaign_id: CAMPAIGN_ID,
    campaign_status: 1,
    campaign_is_evergreen: false,
    leads_count: 120,
    contacted_count: 80,
    open_count: 41,
    reply_count: 9,
    link_click_count: 3,
    bounced_count: 2,
    unsubscribed_count: 1,
    completed_count: 30,
    emails_sent_count: 160,
    new_leads_contacted_count: 80,
    total_opportunities: 4,
    total_opportunity_value: 12000,
  },
];

/**
 * The Lead object: `status` is the sending status and `lt_interest_status`
 * the interest status; custom variables come back in `payload`.
 * https://developer.instantly.ai/api-reference/lead/get-lead
 *
 * `PATCH /api/v2/leads/{id}` and `DELETE /api/v2/leads/{id}` answer the same
 * object. Body fields the pack sends to PATCH: `first_name`, `last_name`,
 * `company_name`, `job_title`, `website`, `phone`, `personalization`,
 * `lt_interest_status`, `custom_variables`. DELETE takes no body.
 * https://developer.instantly.ai/api-reference/lead/patch-lead
 * https://developer.instantly.ai/api-reference/lead/delete-lead
 */
export const leadResponse = {
  id: LEAD_ID,
  timestamp_created: "2026-12-01T10:00:00.000Z",
  timestamp_updated: "2026-12-09T16:20:00.000Z",
  organization: WORKSPACE_ID,
  campaign: CAMPAIGN_ID,
  status: 1,
  email: LEAD_EMAIL,
  first_name: "Grace",
  last_name: "Hopper",
  company_name: "Example Compilers",
  company_domain: "example.test",
  lt_interest_status: 1,
  email_open_count: 3,
  email_reply_count: 1,
  email_click_count: 0,
  status_summary: {},
  timestamp_last_contact: "2026-12-08T08:00:00.000Z",
  timestamp_last_reply: "2026-12-09T16:20:00.000Z",
  payload: { firstName: "Grace", past_customer: true },
};

/**
 * `POST /api/v2/leads/list` answers `{ items, next_starting_after }` with
 * Lead objects. It is a POST because its filters do not fit a query string.
 * Body fields the pack sends: `campaign`, `contacts`, `search`, `filter`,
 * `limit`, `starting_after`.
 * https://developer.instantly.ai/api-reference/lead/list-leads
 */
export const listLeadsResponse = {
  items: [leadResponse],
  next_starting_after: LEAD_ID,
};

/**
 * `POST /api/v2/leads/add` answers counts and a `created_leads` summary.
 * Body fields the pack sends: `campaign_id`, `skip_if_in_workspace`,
 * `idempotency_key`, and `leads[]` with `email`, `first_name`, `last_name`,
 * `company_name`, `job_title`, `website`, `phone`, `personalization` and
 * `custom_variables`.
 * https://developer.instantly.ai/api-reference/lead/add-leads-in-bulk-to-a-campaign-or-list
 */
export const addLeadsResponse = {
  status: "success",
  total_sent: 1,
  leads_uploaded: 1,
  in_blocklist: 0,
  blocklist_used: null,
  duplicated_leads: 0,
  skipped_count: 0,
  invalid_email_count: 0,
  incomplete_count: 0,
  duplicate_email_count: 0,
  remaining_in_plan: 9993,
  created_leads: [{ index: 0, id: LEAD_ID, email: LEAD_EMAIL }],
};

/** The same call when the lead is already in the campaign: nothing is added. */
export const addLeadsAlreadyThereResponse = {
  ...addLeadsResponse,
  leads_uploaded: 0,
  duplicated_leads: 1,
  created_leads: [],
};

/**
 * Webhook payloads. Every event carries `timestamp`, `event_type`,
 * `workspace`, `campaign_id` and `campaign_name`; an event about a lead adds
 * `lead_email`, and may add `email_account`, the step fields, the reply
 * fields and the bounce fields. The page describes no event or delivery id
 * and no signature. A lead's own data may be merged in as extra top-level
 * keys.
 * https://developer.instantly.ai/webhook-events
 */
const webhookBase = {
  workspace: WORKSPACE_ID,
  campaign_id: CAMPAIGN_ID,
  campaign_name: "Q4 founders outreach",
  lead_email: LEAD_EMAIL,
  email_account: "ada@sender.example.test",
};

export const replyReceivedWebhook = {
  timestamp: "2026-12-09T16:20:00.000Z",
  event_type: "reply_received",
  ...webhookBase,
  unibox_url: "https://app.instantly.ai/app/unibox?thread=abc123",
  step: 1,
  variant: 1,
  is_first: true,
  reply_text_snippet: "Thanks for reaching out. Could we talk on Thursday?",
  reply_subject: "Re: A quick question",
  reply_text: "Thanks for reaching out. Could we talk on Thursday?\n\nGrace",
  reply_html: "<p>Thanks for reaching out. Could we talk on Thursday?</p>",
  // Lead data merged into the payload.
  past_customer: true,
};

export const leadInterestedWebhook = {
  timestamp: "2026-12-09T16:25:00.000Z",
  event_type: "lead_interested",
  ...webhookBase,
};

export const emailBouncedWebhook = {
  timestamp: "2026-12-10T08:00:03.000Z",
  event_type: "email_bounced",
  ...webhookBase,
  step: 2,
  variant: 1,
  is_first: true,
  bounce_type: "hard",
  bounce_reason: "invalid_recipient",
};

export const leadUnsubscribedWebhook = {
  timestamp: "2026-12-10T09:12:44.000Z",
  event_type: "lead_unsubscribed",
  ...webhookBase,
};

/**
 * An event the pack does not declare (`email_sent`), which a webhook created
 * with `event_type: "all_events"` also delivers.
 * https://developer.instantly.ai/api-reference/webhook/create-webhook
 */
export const emailSentWebhook = {
  timestamp: "2026-12-08T08:00:00.000Z",
  event_type: "email_sent",
  ...webhookBase,
  step: 1,
  variant: 1,
  is_first: true,
  email_id: "01a2608e-5a8d-7168-afbe-eb69bf2c297e",
  email_subject: "A quick question",
};
