import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ActionError } from "@owneverything/core";
import {
  generateSourceSecret,
  openSourceSecret,
  sealSourceSecret,
} from "./secrets.ts";

test("a sealed source secret opens only for its workspace, source, version and key", () => {
  const key = randomBytes(32);
  const secret = generateSourceSecret();
  const source = "4f8c0d1e-5c63-4e1a-9b31-2f7d7f0c2a11";
  const sealed = sealSourceSecret(secret, key, "workspace-a", source, 2);
  assert.ok(!sealed.includes(secret));
  assert.equal(openSourceSecret(sealed, key, "workspace-a", source, 2), secret);
  const refused = (open: () => string) =>
    assert.throws(open, (error) => {
      assert.ok(error instanceof ActionError);
      // The failure names no secret and no key material.
      assert.ok(!error.message.includes(secret));
      return true;
    });
  // Another workspace, another source, and a version from before or after a rotation.
  refused(() => openSourceSecret(sealed, key, "workspace-b", source, 2));
  refused(() =>
    openSourceSecret(sealed, key, "workspace-a", "0b8c0d1e-5c63-4e1a-9b31-2f7d7f0c2a22", 2),
  );
  refused(() => openSourceSecret(sealed, key, "workspace-a", source, 1));
  refused(() => openSourceSecret(sealed, key, "workspace-a", source, 3));
  refused(() => openSourceSecret(sealed, randomBytes(32), "workspace-a", source, 2));
  // Each seal uses a fresh nonce.
  assert.notEqual(sealSourceSecret(secret, key, "workspace-a", source, 2), sealed);
});
