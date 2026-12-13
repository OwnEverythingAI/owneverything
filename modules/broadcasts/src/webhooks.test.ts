import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { signStandardWebhook } from "@owneverything/core";
import {
  CIRCUIT_BREAKER_MAX_BOUNCE_RATE,
  CIRCUIT_BREAKER_MAX_COMPLAINT_RATE,
  computeRollingWindowCutoff,
  evaluateBroadcastCircuitBreaker,
  normalizeBroadcastWebhookEvent,
  verifyAndNormalizeBroadcastWebhook,
} from "./webhooks.ts";

function makeWhsec(): string {
  return `whsec_${randomBytes(32).toString("base64")}`;
}

function makeSignedRequest(
  secret: string,
  payload: unknown,
  options: {
    id?: string;
    timestamp?: string;
    extraHeaders?: Record<string, string>;
  } = {},
) {
  const id = options.id ?? "msg_evt_001";
  const timestamp =
    options.timestamp ?? String(Math.floor(Date.now() / 1000));
  const rawBody = JSON.stringify(payload);
  const signature = signStandardWebhook(secret, id, timestamp, rawBody);
  return {
    rawBody,
    headers: {
      "svix-id": id,
      "svix-timestamp": timestamp,
      "svix-signature": signature,
      ...(options.extraHeaders ?? {}),
    },
  };
}

test("verifyAndNormalizeBroadcastWebhook fails closed on missing secrets, invalid/expired signatures, and untrusted headers, and supports rotated comma-separated secrets", () => {
  const secret = makeWhsec();
  const rotatedOldSecret = makeWhsec();
  const payload = {
    type: "email.bounced",
    data: {
      email_id: "re_msg_1",
      to: ["Bouncee@Example.com"],
      bounce: { type: "hard" },
      tags: { organizationId: "org_1" },
    },
  };

  // No secrets configured -> 503
  const req = makeSignedRequest(secret, payload);
  const noSecret = verifyAndNormalizeBroadcastWebhook({
    rawBody: req.rawBody,
    headers: req.headers,
    candidateSecrets: [],
  });
  assert.equal(noSecret.ok, false);
  if (!noSecret.ok) assert.equal(noSecret.status, 503);

  // Rotated comma-separated secrets verify both new and old whsec_ keys
  const rotatedReq = makeSignedRequest(rotatedOldSecret, payload);
  const rotatedOk = verifyAndNormalizeBroadcastWebhook({
    rawBody: rotatedReq.rawBody,
    headers: rotatedReq.headers,
    candidateSecrets: [
      { secret: `${secret}, ${rotatedOldSecret}`, scope: "global" },
    ],
  });
  assert.equal(rotatedOk.ok, true);

  // Missing signature headers -> 401
  const missingHdr = verifyAndNormalizeBroadcastWebhook({
    rawBody: req.rawBody,
    headers: {},
    candidateSecrets: [{ secret, scope: "global" }],
  });
  assert.equal(missingHdr.ok, false);
  if (!missingHdr.ok) assert.equal(missingHdr.status, 401);

  // Expired timestamp -> 401
  const staleReq = makeSignedRequest(secret, payload, {
    timestamp: String(Math.floor(Date.now() / 1000) - 900),
  });
  const expired = verifyAndNormalizeBroadcastWebhook({
    rawBody: staleReq.rawBody,
    headers: staleReq.headers,
    candidateSecrets: [{ secret, scope: "global" }],
  });
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.status, 401);

  // Global secret WITHOUT signed payload/tag organizationId must reject even if HTTP header is supplied -> 403
  const untaggedPayload = {
    type: "email.bounced",
    data: { email_id: "re_msg_2", to: ["user@example.com"] },
  };
  const headerOnlyReq = makeSignedRequest(secret, untaggedPayload, {
    extraHeaders: { "x-owneverything-organization-id": "org_spoofed" },
  });
  const missingSignedTenant = verifyAndNormalizeBroadcastWebhook({
    rawBody: headerOnlyReq.rawBody,
    headers: headerOnlyReq.headers,
    candidateSecrets: [{ secret, scope: "global" }],
  });
  assert.equal(missingSignedTenant.ok, false);
  if (!missingSignedTenant.ok) {
    assert.equal(missingSignedTenant.status, 403);
    assert.equal(missingSignedTenant.code, "MISSING_SIGNED_TENANT_ATTRIBUTION");
  }

  // Header/tag mismatch -> 403
  const mismatchReq = makeSignedRequest(secret, payload, {
    extraHeaders: { "x-owneverything-workspace-id": "org_other" },
  });
  const mismatch = verifyAndNormalizeBroadcastWebhook({
    rawBody: mismatchReq.rawBody,
    headers: mismatchReq.headers,
    candidateSecrets: [{ secret, scope: "global" }],
  });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) {
    assert.equal(mismatch.status, 403);
    assert.equal(mismatch.code, "TENANT_HEADER_MISMATCH");
  }

  // Scoped sender secret rejects conflicting signed tag organizationId -> 403
  const scopedMismatch = verifyAndNormalizeBroadcastWebhook({
    rawBody: req.rawBody,
    headers: req.headers,
    candidateSecrets: [
      { secret, scope: "sender", organizationId: "org_2", senderId: "snd_2" },
    ],
  });
  assert.equal(scopedMismatch.ok, false);
  if (!scopedMismatch.ok) {
    assert.equal(scopedMismatch.status, 403);
    assert.equal(scopedMismatch.code, "TENANT_MISMATCH");
  }
});

test("verifyAndNormalizeBroadcastWebhook verifies valid Resend hard bounce and complaint payloads", () => {
  const secret = makeWhsec();
  const bounceReq = makeSignedRequest(secret, {
    type: "email.bounced",
    created_at: "2026-12-01T10:00:00.000Z",
    data: {
      email_id: "re_123",
      to: ["HardBounce@Example.com"],
      bounce: { type: "permanent" },
      tags: [{ name: "organizationId", value: "org_golden" }],
    },
  });

  const bounceRes = verifyAndNormalizeBroadcastWebhook({
    rawBody: bounceReq.rawBody,
    headers: bounceReq.headers,
    candidateSecrets: [{ secret, scope: "global" }],
  });
  assert.equal(bounceRes.ok, true);
  if (bounceRes.ok) {
    assert.equal(bounceRes.organizationId, "org_golden");
    assert.equal(bounceRes.event.provider, "resend");
    assert.equal(bounceRes.event.kind, "hard_bounce");
    assert.equal(bounceRes.event.outcome, "processed");
    assert.equal(bounceRes.event.recipientEmail, "hardbounce@example.com");
    assert.equal(bounceRes.event.providerMessageId, "re_123");
    assert.equal(bounceRes.event.sourceEventId, "msg_evt_001");
    assert.equal(bounceRes.event.eventHash.length, 64);
  }

  const complaintReq = makeSignedRequest(
    secret,
    {
      type: "email.complained",
      data: {
        email_id: "re_456",
        to: ["SpamReporter@Example.com"],
      },
    },
    { id: "msg_evt_002" },
  );

  const complaintRes = verifyAndNormalizeBroadcastWebhook({
    rawBody: complaintReq.rawBody,
    headers: complaintReq.headers,
    candidateSecrets: [
      {
        secret,
        scope: "sender",
        organizationId: "org_golden",
        senderId: "snd_golden",
      },
    ],
  });
  assert.equal(complaintRes.ok, true);
  if (complaintRes.ok) {
    assert.equal(complaintRes.senderId, "snd_golden");
    assert.equal(complaintRes.event.kind, "complaint");
    assert.equal(complaintRes.event.recipientEmail, "spamreporter@example.com");
  }
});

test("normalizeBroadcastWebhookEvent ignores soft/transient bounces and delivery events", () => {
  const softBounce = normalizeBroadcastWebhookEvent({
    payload: {
      type: "email.bounced",
      data: {
        email_id: "re_soft",
        to: ["temp@example.com"],
        bounce: { type: "transient" },
      },
    },
    rawBody: '{"soft":1}',
    webhookId: "evt_soft",
    organizationId: "org_1",
  });
  assert.equal(softBounce.kind, "ignored");
  assert.equal(softBounce.outcome, "ignored");

  const postmarkSoft = normalizeBroadcastWebhookEvent({
    payload: {
      RecordType: "Bounce",
      Type: "SoftBounce",
      Email: "temp@example.com",
      MessageID: "pm_1",
    },
    rawBody: '{"pm":1}',
    webhookId: "evt_pm_soft",
  });
  assert.equal(postmarkSoft.provider, "postmark");
  assert.equal(postmarkSoft.kind, "ignored");
  assert.equal(postmarkSoft.outcome, "ignored");

  const delivered = normalizeBroadcastWebhookEvent({
    payload: {
      type: "email.delivered",
      data: { email_id: "re_ok", to: ["ok@example.com"] },
    },
    rawBody: '{"ok":1}',
    webhookId: "evt_ok",
  });
  assert.equal(delivered.kind, "ignored");
  assert.equal(delivered.outcome, "ignored");

  const tempBounce = normalizeBroadcastWebhookEvent({
    payload: {
      type: "email.bounced",
      data: {
        email_id: "re_temp",
        to: ["temp2@example.com"],
        bounce: { type: "Temporary" },
      },
    },
    rawBody: '{"temp":1}',
    webhookId: "evt_temp",
  });
  assert.equal(tempBounce.kind, "ignored");
  assert.equal(tempBounce.outcome, "ignored");
});

test("verifyAndNormalizeBroadcastWebhook leaves senderId null when multiple senders share the same webhook secret", () => {
  const sharedSecret = makeWhsec();
  const req = makeSignedRequest(sharedSecret, {
    type: "email.bounced",
    data: {
      email_id: "re_shared",
      to: ["bounce@example.test"],
      bounce: { type: "hard" },
    },
  });

  const sharedRes = verifyAndNormalizeBroadcastWebhook({
    rawBody: req.rawBody,
    headers: req.headers,
    candidateSecrets: [
      {
        secret: sharedSecret,
        scope: "sender",
        organizationId: "org_shared",
        senderId: "snd_1",
      },
      {
        secret: sharedSecret,
        scope: "sender",
        organizationId: "org_shared",
        senderId: "snd_2",
      },
    ],
  });
  assert.equal(sharedRes.ok, true);
  if (sharedRes.ok) {
    assert.equal(sharedRes.organizationId, "org_shared");
    assert.equal(sharedRes.senderId, null);
  }

  // Same sender appearing twice via rotated secret entries still attributes to that single sender
  const singleSenderRotatedRes = verifyAndNormalizeBroadcastWebhook({
    rawBody: req.rawBody,
    headers: req.headers,
    candidateSecrets: [
      {
        secret: `${sharedSecret}, ${sharedSecret}`,
        scope: "sender",
        organizationId: "org_shared",
        senderId: "snd_only",
      },
    ],
  });
  assert.equal(singleSenderRotatedRes.ok, true);
  if (singleSenderRotatedRes.ok) {
    assert.equal(singleSenderRotatedRes.senderId, "snd_only");
  }
});

test("evaluateBroadcastCircuitBreaker enforces >=20 sends and >3% bounce / >0.1% complaint across cumulative and 7-day rolling window with cbResetAt clamp", () => {
  assert.equal(CIRCUIT_BREAKER_MAX_BOUNCE_RATE, 0.03);
  assert.equal(CIRCUIT_BREAKER_MAX_COMPLAINT_RATE, 0.001);

  const now = new Date("2026-12-10T00:00:00.000Z");
  const cutoff = computeRollingWindowCutoff(now, 7);
  assert.equal(cutoff.toISOString(), "2026-12-03T00:00:00.000Z");

  const resetAfterCutoff = new Date("2026-12-08T12:00:00.000Z");
  assert.equal(
    computeRollingWindowCutoff(now, 7, resetAfterCutoff).toISOString(),
    "2026-12-08T12:00:00.000Z",
  );

  // Below 20 sends -> never trips
  const underMin = evaluateBroadcastCircuitBreaker({
    sentCountTotal: 19,
    bouncedCountTotal: 5,
    complainedCountTotal: 2,
    cbResetSentTotal: 0,
    cbResetBouncedTotal: 0,
    cbResetComplainedTotal: 0,
    rolling7dSent: 19,
    rolling7dBounced: 5,
    rolling7dComplained: 2,
  });
  assert.equal(underMin.tripped, false);

  // Exactly 3.0% bounce (3/100) and 0.1% complaint (1/1000) -> does NOT trip (> strictly)
  const boundary = evaluateBroadcastCircuitBreaker({
    sentCountTotal: 1000,
    bouncedCountTotal: 30,
    complainedCountTotal: 1,
    cbResetSentTotal: 0,
    cbResetBouncedTotal: 0,
    cbResetComplainedTotal: 0,
    rolling7dSent: 1000,
    rolling7dBounced: 30,
    rolling7dComplained: 1,
  });
  assert.equal(boundary.tripped, false);

  // Cumulative healthy after reset, but 7-day rolling window exceeds >3% -> trips on rolling_7d
  const rollingTrip = evaluateBroadcastCircuitBreaker({
    sentCountTotal: 2000,
    bouncedCountTotal: 50,
    complainedCountTotal: 0,
    cbResetSentTotal: 1900,
    cbResetBouncedTotal: 49,
    cbResetComplainedTotal: 0,
    rolling7dSent: 25,
    rolling7dBounced: 1,
    rolling7dComplained: 0,
  });
  assert.equal(rollingTrip.tripped, true);
  assert.equal(rollingTrip.triggeredBy, "rolling_7d");

  // Cumulative since-reset exceeds >0.1% complaint rate (1/20 = 5%) -> trips
  const complaintTrip = evaluateBroadcastCircuitBreaker({
    sentCountTotal: 120,
    bouncedCountTotal: 10,
    complainedCountTotal: 2,
    cbResetSentTotal: 100,
    cbResetBouncedTotal: 10,
    cbResetComplainedTotal: 1,
    rolling7dSent: 10,
    rolling7dBounced: 0,
    rolling7dComplained: 0,
  });
  assert.equal(complaintTrip.tripped, true);
  assert.equal(complaintTrip.triggeredBy, "since_reset");
});
