import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  credentialKey,
  sealCredential,
  openCredential,
} from "./credentials.ts";
test("credential encryption authenticates workspace, identity, version and ciphertext", () => {
  const key = credentialKey(randomBytes(32).toString("base64")),
    secret = "private-provider-credential",
    sealed = sealCredential(secret, key, "workspace", "connection", 1);
  assert.equal(
    openCredential(sealed, key, "workspace", "connection", 1),
    secret,
  );
  assert.notEqual(
    sealed,
    sealCredential(secret, key, "workspace", "connection", 1),
  );
  for (const [organization, id, version] of [
    ["other", "connection", 1],
    ["workspace", "other", 1],
    ["workspace", "connection", 2],
  ] as const)
    assert.throws(() => openCredential(sealed, key, organization, id, version));
  assert.throws(() =>
    openCredential(sealed, randomBytes(32), "workspace", "connection", 1),
  );
  const parts = sealed.split(".");
  parts[2] = Buffer.from("tampered").toString("base64");
  assert.throws(() =>
    openCredential(parts.join("."), key, "workspace", "connection", 1),
  );
  for (const input of [
    "",
    "abc",
    randomBytes(16).toString("base64"),
    randomBytes(33).toString("base64"),
  ])
    assert.throws(() => credentialKey(input), /32 base64/);
});
