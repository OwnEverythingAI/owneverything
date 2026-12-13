import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import {
  openSenderSecret,
  parseBroadcastsEncryptionKey,
  resolveBroadcastsEncryptionKey,
  sealSenderSecret,
} from "./credentials.ts";

test("parseBroadcastsEncryptionKey accepts 32-byte base64 key and rejects invalid keys", () => {
  const validKey = randomBytes(32).toString("base64");
  const parsed = parseBroadcastsEncryptionKey(validKey);
  assert.equal(parsed.length, 32);

  assert.throws(() => parseBroadcastsEncryptionKey("short"));
  assert.throws(() =>
    parseBroadcastsEncryptionKey(randomBytes(16).toString("base64")),
  );
});

test("resolveBroadcastsEncryptionKey prefers explicit key, then env, then HKDF from app key or auth secret", () => {
  const prevBroadcastKey = process.env["OWNEVERYTHING_BROADCASTS_ENCRYPTION_KEY"];
  const prevAppKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
  const prevAuthSecret = process.env["OWNEVERYTHING_AUTH_SECRET"];

  try {
    const explicit = randomBytes(32).toString("base64");
    const envKey = randomBytes(32).toString("base64");
    const appKey = randomBytes(32).toString("base64");

    process.env["OWNEVERYTHING_BROADCASTS_ENCRYPTION_KEY"] = envKey;
    process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = appKey;
    process.env["OWNEVERYTHING_AUTH_SECRET"] = "test-auth-secret";

    assert.deepEqual(
      resolveBroadcastsEncryptionKey(explicit),
      Buffer.from(explicit, "base64"),
    );
    assert.deepEqual(
      resolveBroadcastsEncryptionKey(),
      Buffer.from(envKey, "base64"),
    );

    delete process.env["OWNEVERYTHING_BROADCASTS_ENCRYPTION_KEY"];
    const appHkdf1 = resolveBroadcastsEncryptionKey();
    const appHkdf2 = resolveBroadcastsEncryptionKey();
    assert.equal(appHkdf1.length, 32);
    assert.deepEqual(appHkdf1, appHkdf2);
    assert.notDeepEqual(appHkdf1, Buffer.from(appKey, "base64"));

    delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
    const hkdfKey1 = resolveBroadcastsEncryptionKey();
    const hkdfKey2 = resolveBroadcastsEncryptionKey();
    assert.equal(hkdfKey1.length, 32);
    assert.deepEqual(hkdfKey1, hkdfKey2);
    assert.notDeepEqual(hkdfKey1, Buffer.from(envKey, "base64"));
    assert.notDeepEqual(hkdfKey1, appHkdf1);

    delete process.env["OWNEVERYTHING_AUTH_SECRET"];
    assert.throws(() => resolveBroadcastsEncryptionKey());
  } finally {
    if (prevBroadcastKey === undefined) {
      delete process.env["OWNEVERYTHING_BROADCASTS_ENCRYPTION_KEY"];
    } else {
      process.env["OWNEVERYTHING_BROADCASTS_ENCRYPTION_KEY"] = prevBroadcastKey;
    }
    if (prevAppKey === undefined) {
      delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
    } else {
      process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = prevAppKey;
    }
    if (prevAuthSecret === undefined) {
      delete process.env["OWNEVERYTHING_AUTH_SECRET"];
    } else {
      process.env["OWNEVERYTHING_AUTH_SECRET"] = prevAuthSecret;
    }
  }
});

test("sealSenderSecret / openSenderSecret binds tenant, sender, version, and secret kind via AAD", () => {
  const key = randomBytes(32);
  const sealed = sealSenderSecret(
    "re_test_api_key_placeholder",
    key,
    "org_1",
    "sender_1",
    1,
    "api_key",
  );

  assert.equal(
    openSenderSecret(sealed, key, "org_1", "sender_1", 1, "api_key"),
    "re_test_api_key_placeholder",
  );

  assert.throws(() =>
    openSenderSecret(sealed, key, "org_2", "sender_1", 1, "api_key"),
  );
  assert.throws(() =>
    openSenderSecret(sealed, key, "org_1", "sender_2", 1, "api_key"),
  );
  assert.throws(() =>
    openSenderSecret(sealed, key, "org_1", "sender_1", 2, "api_key"),
  );
  assert.throws(() =>
    openSenderSecret(sealed, key, "org_1", "sender_1", 1, "webhook_secret"),
  );
  assert.throws(() =>
    openSenderSecret(
      sealed,
      randomBytes(32),
      "org_1",
      "sender_1",
      1,
      "api_key",
    ),
  );
});
