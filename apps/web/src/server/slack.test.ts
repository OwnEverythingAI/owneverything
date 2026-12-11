import { test } from "node:test";
import assert from "node:assert/strict";
import { slackCaptureConfig } from "./slack.ts";

const base = {
  OWNEVERYTHING_ORGANIZATION_ID: "local-workspace",
  OWNEVERYTHING_SLACK_SIGNING_SECRET: "disposable-slack-signing-secret-for-tests",
};

test("Slack events need only the signing secret; configured IDs are still validated", () => {
  // A workspace behind a forwarding control plane is provisioned with the secret alone.
  const secretOnly = slackCaptureConfig(base);
  assert.ok(secretOnly.success);
  assert.equal(secretOnly.data.organizationId, "local-workspace");
  assert.equal(secretOnly.data.teamId, undefined);
  assert.equal(secretOnly.data.appId, undefined);
  assert.equal(secretOnly.data.botUserId, undefined);
  // Blank variables, as an env file template leaves them, are absent.
  assert.ok(
    slackCaptureConfig({
      ...base,
      OWNEVERYTHING_SLACK_TEAM_ID: "",
      OWNEVERYTHING_SLACK_APP_ID: " ",
      OWNEVERYTHING_SLACK_BOT_USER_ID: "",
    }).success,
  );
  const bound = slackCaptureConfig({
    ...base,
    OWNEVERYTHING_SLACK_TEAM_ID: "T0123456789",
    OWNEVERYTHING_SLACK_APP_ID: "A0123456789",
    OWNEVERYTHING_SLACK_BOT_USER_ID: "U0123456789",
  });
  assert.ok(bound.success);
  assert.equal(bound.data.teamId, "T0123456789");
  assert.equal(bound.data.appId, "A0123456789");
  assert.equal(bound.data.botUserId, "U0123456789");

  // Still not configured (503): no secret, a short secret, or a malformed ID,
  // which must never silently turn a restriction off.
  const { OWNEVERYTHING_SLACK_SIGNING_SECRET: _, ...withoutSecret } = base;
  assert.equal(slackCaptureConfig(withoutSecret).success, false);
  assert.equal(
    slackCaptureConfig({ ...base, OWNEVERYTHING_SLACK_SIGNING_SECRET: "short" })
      .success,
    false,
  );
  for (const malformed of [
    { OWNEVERYTHING_SLACK_TEAM_ID: "not-a-team" },
    { OWNEVERYTHING_SLACK_APP_ID: "T0123456789" },
    { OWNEVERYTHING_SLACK_BOT_USER_ID: "bot" },
  ])
    assert.equal(slackCaptureConfig({ ...base, ...malformed }).success, false);
});
