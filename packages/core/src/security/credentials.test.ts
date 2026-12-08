import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { ActionError } from "../actions/registry.ts";
import {
  openSecret,
  openSecretRecord,
  parseEncryptionKey,
  resolveWorkspaceEncryptionKey,
  sealSecret,
  sealSecretRecord,
} from "./credentials.ts";

test("parseEncryptionKey validates 32-byte base64 keys", () => {
  const valid = randomBytes(32).toString("base64");
  assert.equal(parseEncryptionKey(valid).length, 32);

  for (const invalid of [
    "",
    "not-base64",
    randomBytes(16).toString("base64"),
    randomBytes(33).toString("base64"),
  ]) {
    assert.throws(
      () => parseEncryptionKey(invalid, "Test encryption"),
      (err: unknown) =>
        err instanceof ActionError &&
        err.code === "INVALID_INPUT" &&
        /32 base64-encoded bytes/.test(err.message),
    );
  }
});

test("sealSecret and openSecret authenticate AAD and ciphertext", () => {
  const key = parseEncryptionKey(randomBytes(32).toString("base64"));
  const sealed = sealSecret("top-secret-value", key, ["org-1", "conn-1", 1]);
  assert.equal(openSecret(sealed, key, ["org-1", "conn-1", 1]), "top-secret-value");
  assert.notEqual(sealed, sealSecret("top-secret-value", key, ["org-1", "conn-1", 1]));

  for (const badAad of [
    ["org-2", "conn-1", 1],
    ["org-1", "conn-2", 1],
    ["org-1", "conn-1", 2],
  ] as const) {
    assert.throws(() => openSecret(sealed, key, badAad));
  }

  const wrongKey = parseEncryptionKey(randomBytes(32).toString("base64"));
  assert.throws(() => openSecret(sealed, wrongKey, ["org-1", "conn-1", 1]));

  const parts = sealed.split(".");
  parts[2] = Buffer.from("tampered").toString("base64");
  assert.throws(() => openSecret(parts.join("."), key, ["org-1", "conn-1", 1]));
});

test("openSecret reads legacy JSON.stringify AAD iv.tag.ciphertext wire format", () => {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(JSON.stringify(["org-legacy", "item-1", 3])));
  const ciphertext = Buffer.concat([
    cipher.update("legacy-token", "utf8"),
    cipher.final(),
  ]);
  const legacySealed = [iv, cipher.getAuthTag(), ciphertext]
    .map((b) => b.toString("base64"))
    .join(".");

  assert.equal(
    openSecret(legacySealed, key, ["org-legacy", "item-1", 3]),
    "legacy-token",
  );
});

test("sealSecretRecord and openSecretRecord round-trip flat string maps", () => {
  const key = randomBytes(32);
  const sealed = sealSecretRecord(
    { accessToken: "tok_123", refreshToken: "ref_456" },
    key,
    ["org-1", "conn-1", 1],
  );
  assert.deepEqual(openSecretRecord(sealed, key, ["org-1", "conn-1", 1]), {
    accessToken: "tok_123",
    refreshToken: "ref_456",
  });
});

test("resolveWorkspaceEncryptionKey checks explicit, env precedence, and HKDF fallback", () => {
  const prevConn = process.env["TEST_CONN_KEY"];
  const prevApp = process.env["TEST_APP_KEY"];
  const prevAuth = process.env["OWNEVERYTHING_AUTH_SECRET"];
  try {
    const k1 = randomBytes(32).toString("base64");
    const k2 = randomBytes(32).toString("base64");
    const k3 = randomBytes(32).toString("base64");

    process.env["TEST_CONN_KEY"] = k2;
    process.env["TEST_APP_KEY"] = k3;
    delete process.env["OWNEVERYTHING_AUTH_SECRET"];

    assert.deepEqual(
      resolveWorkspaceEncryptionKey({
        explicitKey: k1,
        envNames: ["TEST_CONN_KEY", "TEST_APP_KEY"],
        hkdfInfo: "test:hkdf",
      }),
      Buffer.from(k1, "base64"),
    );

    assert.deepEqual(
      resolveWorkspaceEncryptionKey({
        envNames: ["TEST_CONN_KEY", "TEST_APP_KEY"],
        hkdfInfo: "test:hkdf",
      }),
      Buffer.from(k2, "base64"),
    );

    process.env["TEST_CONN_KEY"] = "   ";
    assert.deepEqual(
      resolveWorkspaceEncryptionKey({
        envNames: ["TEST_CONN_KEY", "TEST_APP_KEY"],
        hkdfInfo: "test:hkdf",
      }),
      Buffer.from(k3, "base64"),
    );

    delete process.env["TEST_APP_KEY"];
    process.env["OWNEVERYTHING_AUTH_SECRET"] = "test-auth-secret-material-32bytes";
    const derived = resolveWorkspaceEncryptionKey({
      envNames: ["TEST_CONN_KEY", "TEST_APP_KEY"],
      hkdfInfo: "test:hkdf",
    });
    assert.equal(derived.length, 32);

    delete process.env["OWNEVERYTHING_AUTH_SECRET"];
    assert.throws(
      () =>
        resolveWorkspaceEncryptionKey({
          envNames: ["TEST_CONN_KEY", "TEST_APP_KEY"],
          hkdfInfo: "test:hkdf",
          label: "Test",
        }),
      /Test encryption is not configured/,
    );
  } finally {
    if (prevConn === undefined) delete process.env["TEST_CONN_KEY"];
    else process.env["TEST_CONN_KEY"] = prevConn;
    if (prevApp === undefined) delete process.env["TEST_APP_KEY"];
    else process.env["TEST_APP_KEY"] = prevApp;
    if (prevAuth === undefined) delete process.env["OWNEVERYTHING_AUTH_SECRET"];
    else process.env["OWNEVERYTHING_AUTH_SECRET"] = prevAuth;
  }
});
