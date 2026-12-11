import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CreateWorkspaceConnection,
  UpdateWorkspaceConnection,
  type WorkspaceConnectionView,
} from "@owneverything/contracts";
import {
  approvalChannelUpdateInput,
  memberSlackLinks,
  metadataText,
  retryKeyFor,
  slackApp,
  workspaceAppInput,
} from "./approvals-slack-model.ts";

test("connecting the workspace Slack app seals the bot token and names an optional channel", () => {
  const token = "xoxb-disposable-fixture-token-0123456789";
  const built = workspaceAppInput({
    teamId: "T0123456789",
    botToken: ` ${token} `,
    channelId: "C0123456789",
  });
  assert.ok("input" in built);
  const parsed = CreateWorkspaceConnection.parse(built.input);
  assert.equal(parsed.scope, "workspace");
  assert.equal(parsed.provider, "slack");
  assert.deepEqual(parsed.secrets, { botToken: token });
  assert.deepEqual(parsed.metadata, {
    teamId: "T0123456789",
    approvalChannelId: "C0123456789",
  });
  // The token is a secret, never metadata.
  assert.ok(!JSON.stringify(parsed.metadata).includes(token));

  const withoutChannel = workspaceAppInput({
    teamId: "T0123456789",
    botToken: token,
    channelId: "",
  });
  assert.ok("input" in withoutChannel);
  assert.deepEqual(CreateWorkspaceConnection.parse(withoutChannel.input).metadata, {
    teamId: "T0123456789",
  });
  for (const fields of [
    { teamId: "nope", botToken: token, channelId: "" },
    { teamId: "T0123456789", botToken: "xoxp-a-user-token-0123456789", channelId: "" },
    { teamId: "T0123456789", botToken: "", channelId: "" },
    { teamId: "T0123456789", botToken: token, channelId: "#approvals" },
  ])
    assert.ok("error" in workspaceAppInput(fields));
});

test("updating the shared approval channel validates and builds a connection update", () => {
  const connection = {
    id: "5d0c8a51-3f0e-4c58-8c0e-3f1f2a6f7b10",
    version: 2,
  };
  const set = approvalChannelUpdateInput(connection, " C0123456789 ");
  assert.ok("input" in set);
  assert.deepEqual(UpdateWorkspaceConnection.parse(set.input), {
    id: connection.id,
    expectedVersion: 2,
    metadata: { approvalChannelId: "C0123456789" },
  });
  const cleared = approvalChannelUpdateInput(connection, "   ");
  assert.ok("input" in cleared);
  assert.deepEqual(UpdateWorkspaceConnection.parse(cleared.input), {
    id: connection.id,
    expectedVersion: 2,
    metadata: { approvalChannelId: null },
  });
  assert.ok("error" in approvalChannelUpdateInput(connection, "#approvals"));
});

test("slackApp prefers an OAuth connection and falls back to a manual bot token; memberSlackLinks filters active member links", () => {
  const row = (overrides: Partial<WorkspaceConnectionView>) =>
    ({
      id: "5d0c8a51-3f0e-4c58-8c0e-3f1f2a6f7b10",
      provider: "slack",
      kind: "custom",
      scope: "member",
      status: "active",
      broker: "direct",
      brokerConnectionId: null,
      externalAccountId: "U0123456789",
      secretKeys: [],
      metadata: { teamId: "T0123456789" },
      ...overrides,
    }) as WorkspaceConnectionView;

  const manualApp = row({
    id: "5d0c8a51-3f0e-4c58-8c0e-3f1f2a6f7b11",
    scope: "workspace",
    externalAccountId: null,
    secretKeys: ["botToken"],
  });
  const oauthApp = row({
    id: "5d0c8a51-3f0e-4c58-8c0e-3f1f2a6f7b12",
    kind: "oauth2",
    scope: "workspace",
    broker: "nango",
    brokerConnectionId: "nango-slack-1",
    externalAccountId: null,
    secretKeys: [],
  });
  const memberLink = row({});

  assert.equal(
    slackApp([
      memberLink,
      row({ status: "revoked" }),
      row({ provider: "github", scope: "workspace", secretKeys: ["botToken"] }),
      row({ scope: "workspace", externalAccountId: null }),
      row({ scope: "workspace", status: "revoked", secretKeys: ["botToken"] }),
      manualApp,
    ]),
    manualApp,
  );
  // OAuth connection is preferred when both exist.
  assert.equal(slackApp([manualApp, oauthApp]), oauthApp);
  assert.equal(slackApp([memberLink]), null);
  assert.equal(slackApp([]), null);

  assert.deepEqual(
    memberSlackLinks([
      memberLink,
      row({ status: "revoked" }),
      row({ externalAccountId: null }),
      row({ metadata: {} }),
      manualApp,
    ]),
    [memberLink],
  );

  assert.equal(metadataText(manualApp, "teamId"), "T0123456789");
  assert.equal(metadataText(manualApp, "approvalChannelId"), null);

  let made = 0;
  const create = () => `key-${++made}`;
  const first = retryKeyFor(null, "a", create);
  assert.equal(retryKeyFor(first, "a", create), first);
  assert.equal(retryKeyFor(first, "b", create).key, "key-2");
});
