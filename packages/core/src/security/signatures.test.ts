import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  signTimestampedHmac,
  verifyTimestampedHmac,
  type VerifyTimestampedHmac,
} from "./signatures.ts";

const secret = "disposable-signing-secret-for-tests";
const nowMs = 1_800_000_000_000;
const timestamp = String(nowMs / 1000);
const body = '{"hello":"world"}';

test("signTimestampedHmac matches the documented v0 and v1 formats", () => {
  for (const scheme of ["v0", "v1"] as const) {
    const expected = `${scheme}=${createHmac("sha256", secret)
      .update(`${scheme}:${timestamp}:${body}`)
      .digest("hex")}`;
    assert.equal(signTimestampedHmac(scheme, secret, timestamp, body), expected);
    assert.equal(
      signTimestampedHmac(scheme, secret, timestamp, Buffer.from(body)),
      expected,
    );
  }
});

test("verifyTimestampedHmac accepts a valid signature inside the replay window", () => {
  const signature = signTimestampedHmac("v1", secret, timestamp, body);
  assert.equal(
    verifyTimestampedHmac({
      scheme: "v1",
      secret,
      timestamp,
      signature,
      rawBody: body,
      nowMs,
    }),
    true,
  );
  // Clock skew up to five minutes either way is tolerated.
  for (const drift of [-300_000, 300_000])
    assert.equal(
      verifyTimestampedHmac({
        scheme: "v1",
        secret,
        timestamp,
        signature,
        rawBody: body,
        nowMs: nowMs + drift,
      }),
      true,
    );
});

test("verifyTimestampedHmac rejects tampering, replays, wrong schemes and malformed headers", () => {
  const signature = signTimestampedHmac("v1", secret, timestamp, body);
  const valid: VerifyTimestampedHmac = {
    scheme: "v1",
    secret,
    timestamp,
    signature,
    rawBody: body,
    nowMs,
  };
  const rejected: Array<Partial<VerifyTimestampedHmac>> = [
    { rawBody: `${body} ` },
    { secret: "another-signing-secret-for-tests" },
    { secret: "" },
    { nowMs: nowMs + 301_000 },
    { nowMs: nowMs - 301_000 },
    // A signature made for the other scheme never verifies, even with the same secret.
    { signature: signTimestampedHmac("v0", secret, timestamp, body) },
    { scheme: "v0" },
    { signature: signature.toUpperCase() },
    { signature: signature.slice(0, -1) },
    { signature: `${signature}0` },
    { signature: null },
    { signature: undefined },
    { timestamp: null },
    { timestamp: `${timestamp}0` },
    { timestamp: "not-a-time" },
    { timestamp: String(nowMs) },
  ];
  for (const change of rejected)
    assert.equal(
      verifyTimestampedHmac({ ...valid, ...change }),
      false,
      `expected rejection for ${JSON.stringify(change)}`,
    );
});

test("verifyTimestampedHmac signs the timestamp, so a moved timestamp does not verify", () => {
  const signature = signTimestampedHmac("v0", secret, timestamp, body);
  assert.equal(
    verifyTimestampedHmac({
      scheme: "v0",
      secret,
      timestamp: String(nowMs / 1000 + 1),
      signature,
      rawBody: body,
      nowMs,
    }),
    false,
  );
});
