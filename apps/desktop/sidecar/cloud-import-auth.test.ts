import assert from "node:assert/strict";
import { test } from "node:test";
import { exchangeCloudImport } from "./cloud-import-auth.ts";

const input = {
  cloudApiUrl: "https://console.example.org",
  redirectUri: "http://127.0.0.1:51943/oauth/callback",
  code: "one-time-code",
  codeVerifier: "v".repeat(64),
};
const grant = {
  workspaceId: "ws_handoff",
  workspaceName: "Handoff",
  workspaceUrl: "https://work.example.org",
  ownerEmail: "owner@example.org",
  expiresAt: "2099-01-01T00:00:00.000Z",
  importToken: "oe_import_" + "x".repeat(43),
};

test("exchange submits only the code, verifier and loopback URI to the console", async () => {
  const result = await exchangeCloudImport(input, async (url, init) => {
    const { cloudApiUrl, ...expected } = input;
    assert.equal(url, cloudApiUrl + "/api/desktop/import/exchange");
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.deepEqual(JSON.parse(String(init?.body)), expected);
    return Response.json({
      ...grant,
      workspaceUrl: grant.workspaceUrl + "/",
      extra: "discard",
    });
  });
  assert.deepEqual(result, grant);
});

test("reject incomplete, expired or misdirected grants without echoing credentials", async () => {
  for (const patch of [
    { expiresAt: "2000-01-01T00:00:00Z" },
    { importToken: "not-an-import-grant" },
    { ownerEmail: "" },
    { workspaceUrl: input.cloudApiUrl },
    { workspaceUrl: "http://localhost:8080" },
  ]) {
    await assert.rejects(
      exchangeCloudImport(input, async () =>
        Response.json({ ...grant, ...patch }),
      ),
      /invalid or expired|invalid workspace address/,
    );
  }
  await assert.rejects(
    exchangeCloudImport(
      input,
      async () => new Response(grant.importToken, { status: 403 }),
    ),
    {
      message:
        "Cloud could not confirm this move. Sign in and choose a new workspace again.",
    },
  );
});
