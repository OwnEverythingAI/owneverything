import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  signStandardWebhook,
  verifyStandardWebhook,
  type VerifyStandardWebhook,
} from "./standard-webhooks.ts";

const key = Buffer.alloc(24, 5);
const secret = `whsec_${key.toString("base64")}`;
const nowMs = 1_800_000_000_000;
const timestamp = String(nowMs / 1000);
const id = "msg_2b1dYz8Fv3uP0sT";
const body = '{"event_type":"message.received"}';

const valid = (overrides: Partial<VerifyStandardWebhook> = {}) =>
  verifyStandardWebhook({
    secret,
    id,
    timestamp,
    signature: signStandardWebhook(secret, id, timestamp, body),
    rawBody: body,
    nowMs,
    ...overrides,
  });

test("signStandardWebhook signs id.timestamp.body with the base64 key after whsec_", () => {
  const expected = `v1,${createHmac("sha256", key)
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64")}`;
  assert.equal(signStandardWebhook(secret, id, timestamp, body), expected);
  assert.equal(
    signStandardWebhook(secret, id, timestamp, Buffer.from(body)),
    expected,
  );
  // The prefix is optional in the Standard Webhooks format.
  assert.equal(
    signStandardWebhook(key.toString("base64"), id, timestamp, body),
    expected,
  );
});

test("verifyStandardWebhook matches the published Standard Webhooks test vector", () => {
  // From the Standard Webhooks specification's reference implementations.
  const vector = {
    secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
    id: "msg_p5jXN8AQM9LWM0D4loKWxJek",
    timestamp: "1614265330",
    rawBody: '{"test": 2432232314}',
    signature: "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
  };
  assert.equal(
    verifyStandardWebhook({ ...vector, nowMs: 1614265330 * 1000 }),
    true,
  );
});

test("verifyStandardWebhook accepts a valid signature inside the replay window", () => {
  assert.equal(valid(), true);
  assert.equal(valid({ rawBody: Buffer.from(body) }), true);
  assert.equal(valid({ nowMs: nowMs + 299_000 }), true);
  assert.equal(valid({ nowMs: nowMs - 299_000 }), true);
});

test("verifyStandardWebhook accepts any matching entry of a rotated signature list", () => {
  const good = signStandardWebhook(secret, id, timestamp, body);
  const other = signStandardWebhook(
    `whsec_${Buffer.alloc(24, 9).toString("base64")}`,
    id,
    timestamp,
    body,
  );
  assert.equal(valid({ signature: `${other} ${good}` }), true);
  assert.equal(valid({ signature: `v2,ignored ${good}` }), true);
  assert.equal(valid({ signature: other }), false);
});

test("verifyStandardWebhook rejects tampering, replay and malformed input", () => {
  assert.equal(valid({ rawBody: `${body} ` }), false);
  assert.equal(valid({ id: "msg_other" }), false);
  assert.equal(valid({ timestamp: String(nowMs / 1000 + 1) }), false);
  assert.equal(valid({ nowMs: nowMs + 301_000 }), false);
  assert.equal(valid({ nowMs: nowMs - 301_000 }), false);
  assert.equal(valid({ id: null }), false);
  assert.equal(valid({ id: "" }), false);
  assert.equal(valid({ id: "has space" }), false);
  assert.equal(valid({ timestamp: null }), false);
  assert.equal(valid({ timestamp: "soon" }), false);
  assert.equal(valid({ signature: null }), false);
  assert.equal(valid({ signature: "" }), false);
  assert.equal(valid({ signature: "v1," }), false);
  assert.equal(valid({ signature: "v1,not base64!" }), false);
  assert.equal(
    valid({
      signature: signStandardWebhook(secret, id, timestamp, body).replace(
        "v1,",
        "v0,",
      ),
    }),
    false,
  );
});

test("verifyStandardWebhook never verifies with an unusable secret", () => {
  assert.equal(valid({ secret: "" }), false);
  assert.equal(valid({ secret: "whsec_" }), false);
  assert.equal(valid({ secret: "whsec_not base64!" }), false);
  assert.throws(() => signStandardWebhook("", id, timestamp, body));
});
