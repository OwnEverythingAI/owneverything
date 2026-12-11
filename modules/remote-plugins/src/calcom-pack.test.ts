import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  getBundledIntegrationPack,
  type OpenIntegrationPackV2,
} from "@owneverything/contracts";
import { generateInboundHookToken } from "./external-apps.ts";
import {
  REPLAY_ORG_ID,
  createWebhookReplay,
  installPack,
  type ReplayLink,
} from "./fixtures/webhook-replay.ts";
import { clearOutboundSuppressionCache } from "./inbound-webhooks.ts";

const WEBHOOK_SECRET = "cal-webhook-secret";
const BOOKING_UID = "bocWFB6FyBPh9ndxEtbpLm";

/** The envelope the pack reads: `triggerEvent`, `createdAt` and `payload`. */
const booking = (triggerEvent: string, createdAt: string) => ({
  triggerEvent,
  createdAt,
  payload: {
    uid: BOOKING_UID,
    title: "Intro call between Ada and Grace",
    startTime: "2026-12-15T10:00:00Z",
    attendees: [{ email: "grace@example.test" }],
  },
});
const created = booking("BOOKING_CREATED", "2026-12-10T09:30:00.538Z");
const cancelled = booking("BOOKING_CANCELLED", "2026-12-11T14:02:11.004Z");

const signed = (payload: unknown) => ({
  "x-cal-signature-256": createHmac("sha256", WEBHOOK_SECRET)
    .update(JSON.stringify(payload))
    .digest("hex"),
});

function replay(manifest: OpenIntegrationPackV2) {
  clearOutboundSuppressionCache();
  const hookToken = generateInboundHookToken();
  const app = installPack({
    manifest,
    hookToken,
    secrets: { webhookSecret: WEBHOOK_SECRET },
    enabledWebhookEvents: ["booking_created", "booking_cancelled"],
  });
  const link: ReplayLink = {
    organizationId: REPLAY_ORG_ID,
    externalAppId: app.id,
    externalType: "booking",
    externalId: BOOKING_UID,
    module: "crm",
    recordType: "contact",
    recordId: "contact-1",
    title: "Intro call",
    status: null,
    badgeTone: "neutral",
    deepLinkUrl: null,
  };
  const harness = createWebhookReplay(app, [link]);
  return {
    link,
    published: harness.published,
    deliver: (payload: unknown) =>
      harness.deliver(hookToken, payload, signed(payload)),
  };
}

test("Cal.com: keying deliveries on the booking uid drops the cancellation of a booking already seen", async () => {
  const bundled = getBundledIntegrationPack("calcom")!;
  // The pack as first shipped: one key for every event about a booking.
  const keyedOnBooking = structuredClone(bundled);
  keyedOnBooking.inbound!.webhooks![0]!.deliveryIdPath = "payload.uid";
  const { deliver, link, published } = replay(keyedOnBooking);

  assert.equal((await deliver(created)).body["status"], "accepted");
  const second = await deliver(cancelled);

  assert.equal(second.status, 200);
  assert.deepEqual(second.body, { status: "duplicate", deliveryKey: BOOKING_UID });
  assert.deepEqual(
    published.map((p) => p.event.type),
    ["ext.calcom.booking_created"],
  );
  assert.equal(link.status, "Scheduled", "the cancellation never reached the link");
});

test("Cal.com: the bundled pack accepts created then cancelled for one booking and still drops a redelivery", async () => {
  const { deliver, link, published } = replay(getBundledIntegrationPack("calcom")!);

  const first = await deliver(created);
  assert.equal(first.status, 202);
  assert.equal(link.status, "Scheduled");

  const second = await deliver(cancelled);
  assert.equal(second.status, 202);
  assert.equal(second.body["status"], "accepted");
  assert.notEqual(second.body["deliveryKey"], first.body["deliveryKey"]);
  assert.equal(link.status, "Cancelled");
  assert.equal(link.badgeTone, "warning");

  // The same bytes again are the same delivery.
  const again = await deliver(cancelled);
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, {
    status: "duplicate",
    deliveryKey: second.body["deliveryKey"],
  });
  assert.deepEqual(
    published.map((p) => p.event.type),
    ["ext.calcom.booking_created", "ext.calcom.booking_cancelled"],
  );
});
