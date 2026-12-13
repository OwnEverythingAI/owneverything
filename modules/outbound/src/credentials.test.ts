import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  openMailboxApiKey,
  resolveOutboundEncryptionKey,
  sealMailboxApiKey,
} from "./credentials.ts";

describe("outbound mailbox credential sealing", () => {
  it("seals and opens API keys bound to organizationId, mailboxId, and credentialVersion", () => {
    const key = resolveOutboundEncryptionKey(randomBytes(32).toString("base64"));
    const orgId = "org-1";
    const mailboxId = "11111111-1111-4111-8111-111111111111";

    const sealed = sealMailboxApiKey("test-provider-token-123", key, orgId, mailboxId, 1);
    assert.equal(sealed.includes("test-provider-token-123"), false);
    assert.equal(openMailboxApiKey(sealed, key, orgId, mailboxId, 1), "test-provider-token-123");

    assert.throws(() => openMailboxApiKey(sealed, key, "org-2", mailboxId, 1));
    assert.throws(() => openMailboxApiKey(sealed, key, orgId, mailboxId, 2));
  });
});
