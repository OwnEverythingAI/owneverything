import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  WorkspaceApproval,
  WorkspaceApprovalPage,
  WorkspaceConnectionView,
} from "@owneverything/contracts";
import {
  ActionError,
  actionFailures,
  signTimestampedHmac,
  type ServerPlugin,
} from "@owneverything/core";
import type { RolePermissions } from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import {
  SLACK_APPROVAL_ACTIONS,
  corePlugins,
  encodeApprovalCardValue,
  handleSlackInteraction,
  slackApprovalCard,
  type SlackInteractionsOptions,
  type SlackMessageShortcut,
  type SlackMessageShortcutHandler,
  type Workspace,
} from "@owneverything/host/server";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  defaultRolePermissions,
  expectActionError,
  skipWithoutDatabase,
  type Member,
  type TestPlatform,
} from "@owneverything/testing";
import { rolePermissions, withTeamApprovals } from "./role-permissions.ts";

// Team-scoped Approvals Inbox and Slack approval cards (ADR 0063), against a
// real database: live roles, the host role map, approval versions and retries.

const { skip } = skipWithoutDatabase();
const signingSecret = "disposable-slack-signing-secret-for-tests";
const TEAM = "T0TEAMAPPROVALS";

/** Every external effect the test plugin performed, by workspace. */
const sent: Array<{ organizationId: string; to: string; approvedBy?: string }> =
  [];
const effects = (organizationId: string) =>
  sent.filter((effect) => effect.organizationId === organizationId);

/**
 * Two external effects an agent may request. `shared` needs a permission
 * editors hold; `owner` needs one only owners hold.
 */
const plugin: ServerPlugin = {
  manifest: {
    name: "teamtest",
    version: "1.0.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["teamtest:shared", "teamtest:owner"],
    publishes: [],
    subscribes: [],
    actions: ["teamtest.shared.send", "teamtest.owner.send"],
  },
  install({ actions }) {
    for (const scope of ["shared", "owner"] as const)
      actions.register("teamtest", {
        name: `teamtest.${scope}.send`,
        description: "Records one external effect",
        permission: `teamtest:${scope}`,
        mutation: true,
        riskTier: "external_effect",
        agentInvocable: true,
        ...(scope === "shared" ? { editableApprovalFields: ["to"] } : {}),
        input: z.strictObject({ to: z.string().min(1).max(100) }),
        output: z.object({ to: z.string() }),
        handler: async (input, ctx) => {
          sent.push({
            organizationId: ctx.organizationId,
            to: input.to,
            ...(ctx.approvedBy ? { approvedBy: ctx.approvedBy } : {}),
          });
          return { to: input.to };
        },
      });
  },
};

let t: TestPlatform;
/** Owner-only approvals, as the reference role map ships. */
let roles: RolePermissions;
/** The same map with team approvals on. */
let teamRoles: RolePermissions;

before(async () => {
  if (skip) return;
  t = await createTestPlatform({ plugins: [...corePlugins, plugin] });
  const base = defaultRolePermissions(t.platform.actions.plugins.list());
  roles = {
    owner: base.owner,
    editor: base.editor.filter((permission) => permission !== "teamtest:owner"),
    viewer: base.viewer,
  };
  teamRoles = withTeamApprovals(roles, true);
});
after(async () => {
  await t?.close();
});

async function requestApproval(
  organizationId: string,
  scope: "shared" | "owner" = "shared",
  to = "customer@example.test",
) {
  const agent = agentPrincipal(
    organizationId,
    ["teamtest:shared", "teamtest:owner"],
    `agent:team-${randomUUID().slice(0, 8)}`,
    `run-${randomUUID().slice(0, 8)}`,
    { approvalReason: "Follow up with <the customer>" },
  );
  const pending = PendingApprovalOutcome.parse(
    await call(t.platform, agent)(`teamtest.${scope}.send`, { to }),
  );
  return pending.approvalId;
}

async function currentApproval(organizationId: string, id: string) {
  const owner = await createMember(t.platform, organizationId, "owner", {
    rolePermissions: roles,
  });
  return WorkspaceApproval.parse(
    await call(t.platform, owner.principal)("workspace.approval.get", { id }),
  );
}

test("the reference role map keeps approvals owner-only until team approvals are turned on", () => {
  if (process.env["OWNEVERYTHING_TEAM_APPROVALS"] !== "1") {
    assert.ok(rolePermissions.owner.includes("approval:manage"));
    for (const role of ["editor", "viewer"] as const)
      for (const permission of ["approval:read", "approval:manage"])
        assert.ok(!rolePermissions[role].includes(permission));
  }
  assert.equal(withTeamApprovals(rolePermissions, false), rolePermissions);
  const team = withTeamApprovals(rolePermissions, true);
  assert.ok(team.editor.includes("approval:read"));
  assert.ok(team.editor.includes("approval:manage"));
  assert.ok(!team.viewer.includes("approval:read"));
  assert.ok(!team.viewer.includes("approval:manage"));
  assert.deepEqual(team.owner, rolePermissions.owner);
  // Idempotent: turning it on twice grants nothing twice.
  assert.deepEqual(withTeamApprovals(team, true).editor, team.editor);
});

test(
  "an editor granted approval access reviews, edits and resolves beside owners, within the editor's own permissions",
  { skip },
  async () => {
    const organizationId = randomUUID();
    const owner = await createMember(t.platform, organizationId, "owner", {
      rolePermissions: teamRoles,
    });
    const editor = await createMember(t.platform, organizationId, "editor", {
      rolePermissions: teamRoles,
      name: "Grace Editor",
    });
    const asEditor = call(t.platform, editor.principal);

    const first = await requestApproval(organizationId);
    const second = await requestApproval(organizationId);
    const third = await requestApproval(organizationId);
    const ownerOnly = await requestApproval(organizationId, "owner");

    // Inspect.
    const page = WorkspaceApprovalPage.parse(
      await asEditor("workspace.approval.list", { status: "pending" }),
    );
    assert.deepEqual(
      new Set(page.rows.map((row) => row.id)),
      new Set([first, second, third, ownerOnly]),
    );
    assert.deepEqual(await asEditor("workspace.approval.count", {}), {
      pending: 4,
      more: false,
    });

    // Approve as requested: the effect runs once, attributed to the editor.
    const approved = WorkspaceApproval.parse(
      await asEditor("workspace.approval.approve", {
        id: first,
        expectedVersion: 1,
      }),
    );
    assert.equal(approved.status, "approved");
    assert.equal(approved.resolvedBy, editor.userId);
    assert.deepEqual(effects(organizationId), [
      {
        organizationId,
        to: "customer@example.test",
        approvedBy: editor.userId,
      },
    ]);

    // Edit before approving: the edited input runs and the original is kept.
    const edited = WorkspaceApproval.parse(
      await asEditor("workspace.approval.approve", {
        id: second,
        expectedVersion: 1,
        input: { to: "billing@example.test" },
        note: "Sent to billing instead",
      }),
    );
    assert.equal(edited.editedBy, editor.userId);
    assert.deepEqual(edited.input, { to: "billing@example.test" });
    assert.deepEqual(edited.originalInput, { to: "customer@example.test" });
    assert.equal(effects(organizationId).at(-1)?.to, "billing@example.test");

    // Reject.
    const rejected = WorkspaceApproval.parse(
      await asEditor("workspace.approval.reject", {
        id: third,
        expectedVersion: 1,
        note: "Not needed",
      }),
    );
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.resolvedBy, editor.userId);
    assert.equal(effects(organizationId).length, 2);

    // Approval access does not widen what the editor may do: the action's own
    // permission is still required, alone or in a batch.
    await expectActionError(
      asEditor("workspace.approval.approve", {
        id: ownerOnly,
        expectedVersion: 1,
      }),
      "FORBIDDEN",
      /teamtest:owner/,
    );
    const batch = (await asEditor("workspace.approval.batchApprove", {
      ids: [ownerOnly],
    })) as { approvedCount: number; failedCount: number };
    assert.deepEqual(
      { approved: batch.approvedCount, failed: batch.failedCount },
      { approved: 0, failed: 1 },
    );
    assert.equal(effects(organizationId).length, 2);

    // A stale version never resolves anything.
    await expectActionError(
      asEditor("workspace.approval.reject", { id: ownerOnly, expectedVersion: 2 }),
      "CONFLICT",
    );

    // The owner still resolves what the editor could not.
    const byOwner = WorkspaceApproval.parse(
      await call(t.platform, owner.principal)("workspace.approval.approve", {
        id: ownerOnly,
        expectedVersion: 1,
      }),
    );
    assert.equal(byOwner.resolvedBy, owner.userId);
    assert.equal(effects(organizationId).length, 3);
  },
);

test(
  "approval access follows the member's current role, not the principal they signed in with",
  { skip },
  async () => {
    const organizationId = randomUUID();
    const id = await requestApproval(organizationId);

    // Without the grant, an editor is stopped by the permission check.
    const ungranted = await createMember(t.platform, organizationId, "editor", {
      rolePermissions: roles,
    });
    for (const [action, input] of [
      ["workspace.approval.list", {}],
      ["workspace.approval.get", { id }],
      ["workspace.approval.approve", { id, expectedVersion: 1 }],
      ["workspace.approval.reject", { id, expectedVersion: 1 }],
    ] as const)
      await expectActionError(
        call(t.platform, ungranted.principal)(action, input),
        "FORBIDDEN",
        /Missing permission: approval:/,
      );

    // A role map that grants viewers approval access is not honoured.
    const viewer = await createMember(t.platform, organizationId, "viewer", {
      rolePermissions: {
        ...teamRoles,
        viewer: [
          ...teamRoles.viewer,
          "teamtest:shared",
          "approval:read",
          "approval:manage",
        ],
      },
    });
    for (const [action, input] of [
      ["workspace.approval.list", {}],
      ["workspace.approval.approve", { id, expectedVersion: 1 }],
    ] as const)
      await expectActionError(
        call(t.platform, viewer.principal)(action, input),
        "FORBIDDEN",
        /owners, and editors granted approval access/,
      );

    // An editor demoted after signing in loses access with the next call.
    const editor = await createMember(t.platform, organizationId, "editor", {
      rolePermissions: teamRoles,
    });
    await call(t.platform, editor.principal)("workspace.approval.get", { id });
    await setMembership(t.platform.db, organizationId, editor.userId, "viewer");
    await expectActionError(
      call(t.platform, editor.principal)("workspace.approval.approve", {
        id,
        expectedVersion: 1,
      }),
      "FORBIDDEN",
    );
    await setMembership(t.platform.db, organizationId, editor.userId, null);
    await expectActionError(
      call(t.platform, editor.principal)("workspace.approval.get", { id }),
      "FORBIDDEN",
    );

    assert.equal((await currentApproval(organizationId, id)).status, "pending");
    assert.deepEqual(effects(organizationId), []);
  },
);

// ---------------------------------------------------------------------------
// Slack approval cards

interface SlackReply {
  url: string;
  body: {
    text: string;
    replace_original: boolean;
    response_type?: string;
    blocks?: unknown[];
  };
}

const slackUser = () =>
  `U${randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase()}`;

function workspaceFor(
  organizationId: string,
  rolePermissions: RolePermissions,
): Workspace {
  return {
    config: { organizationId, baseURL: "https://workspace.test" },
    platform: t.platform,
    rolePermissions,
  } as unknown as Workspace;
}

async function linkSlack(member: Member, slackUserId: string, teamId = TEAM) {
  return WorkspaceConnectionView.parse(
    await call(t.platform, member.principal)("workspace.connection.create", {
      domain: "chat",
      provider: "slack",
      label: "Slack account",
      kind: "custom",
      scope: "member",
      externalAccountId: slackUserId,
      metadata: { teamId },
    }),
  );
}

let clicks = 0;
/** A click on a card button, as Slack delivers it. `actionTs` identifies the click. */
function click(
  slackUserId: string,
  decision: "approve" | "reject",
  target: { id: string; version: number },
  actionTs = `18000000${String(++clicks).padStart(2, "0")}.000100`,
) {
  return {
    type: "block_actions",
    team: { id: TEAM, domain: "example" },
    user: { id: slackUserId },
    api_app_id: "A0123456789",
    response_url: `https://hooks.slack.com/actions/${TEAM}/1/${randomUUID()}`,
    actions: [
      {
        action_id: SLACK_APPROVAL_ACTIONS[decision],
        block_id: "oe_approval",
        value: encodeApprovalCardValue(target),
        action_ts: actionTs,
      },
    ],
  };
}

async function deliver(
  workspace: Workspace,
  payload: unknown,
  shortcuts?: SlackInteractionsOptions["shortcuts"],
) {
  const body = new URLSearchParams({
    payload: JSON.stringify(payload),
  }).toString();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const replies: SlackReply[] = [];
  const response = await handleSlackInteraction(
    new Request("https://workspace.test/api/slack/interactions", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Slack-Request-Timestamp": timestamp,
        "X-Slack-Signature": signTimestampedHmac(
          "v0",
          signingSecret,
          timestamp,
          body,
        ),
      },
      body,
    }),
    workspace,
    {
      signingSecret,
      // Empty values keep an operator's own Slack binding out of these tests.
      teamId: "",
      appId: "",
      ...(shortcuts ? { shortcuts } : {}),
      fetch: (async (url: URL | RequestInfo, init?: RequestInit) => {
        replies.push({
          url: String(url),
          body: JSON.parse(String(init?.body)) as SlackReply["body"],
        });
        return new Response("ok");
      }) as typeof fetch,
    },
  );
  return { response, replies };
}

test(
  "a linked member's Approve on a Slack card resolves the approval once, however often the click is delivered",
  { skip },
  async () => {
    const organizationId = randomUUID();
    const workspace = workspaceFor(organizationId, teamRoles);
    const owner = await createMember(t.platform, organizationId, "owner", {
      rolePermissions: teamRoles,
      name: "Ada Owner",
    });
    const editor = await createMember(t.platform, organizationId, "editor", {
      rolePermissions: teamRoles,
      name: "Grace Editor",
    });
    const ownerSlack = slackUser();
    const editorSlack = slackUser();
    await linkSlack(owner, ownerSlack);
    await linkSlack(editor, editorSlack);

    const id = await requestApproval(organizationId);
    const pending = await currentApproval(organizationId, id);
    // The card a notifier would post carries exactly what the click sends back.
    const card = slackApprovalCard(pending, {
      inboxUrl: "https://workspace.test/approvals",
    });
    const buttons = (
      card.blocks.at(-1) as { elements: Array<{ value: string }> }
    ).elements;
    assert.equal(buttons[0]?.value, encodeApprovalCardValue(pending));
    const cardText = JSON.stringify(card.blocks);
    assert.ok(cardText.includes("teamtest.shared.send"));
    assert.ok(cardText.includes("— details in Approvals Inbox"));
    assert.ok(!cardText.includes("Follow up with"));
    assert.ok(!cardText.includes("the customer"));

    const payload = click(ownerSlack, "approve", pending);
    const first = await deliver(workspace, payload);
    assert.equal(first.response.status, 200);
    assert.equal(await first.response.text(), "");
    assert.equal(first.replies.length, 1);
    assert.equal(first.replies[0]?.url, payload.response_url);
    assert.equal(first.replies[0]?.body.replace_original, true);
    assert.equal(
      first.replies[0]?.body.text,
      "Approved by Ada Owner: teamtest.shared.send",
    );
    // The buttons are gone, so the card cannot be clicked again.
    assert.ok(
      !JSON.stringify(first.replies[0]?.body.blocks).includes(
        SLACK_APPROVAL_ACTIONS.approve,
      ),
    );

    const resolved = await currentApproval(organizationId, id);
    assert.equal(resolved.status, "approved");
    assert.equal(resolved.resolvedBy, owner.userId);
    assert.equal(resolved.resolutionNote, "Approved in Slack");
    assert.equal(resolved.version, 2);
    assert.deepEqual(effects(organizationId), [
      { organizationId, to: "customer@example.test", approvedBy: owner.userId },
    ]);

    // The control plane retries a forward, or Slack redelivers: same click, same bytes.
    const [again, concurrently] = await Promise.all([
      deliver(workspace, payload),
      deliver(workspace, payload),
    ]);
    for (const repeat of [again, concurrently]) {
      assert.equal(repeat.response.status, 200);
      assert.equal(
        repeat.replies[0]?.body.text,
        "Approved by Ada Owner: teamtest.shared.send",
      );
    }
    assert.equal(effects(organizationId).length, 1);
    // A redelivery replays the recorded result; it is not a second, refused attempt.
    const attempts = () =>
      t.platform.db
        .select({ action: actionFailures.action, outcome: actionFailures.outcome })
        .from(actionFailures)
        .where(eq(actionFailures.organizationId, organizationId));
    assert.deepEqual(await attempts(), []);

    // Someone else clicks a stale copy of the card afterwards, even to reject:
    // nothing changes and their copy is replaced with the real outcome.
    const late = await deliver(workspace, click(editorSlack, "reject", pending));
    assert.equal(late.response.status, 200);
    assert.equal(late.replies[0]?.body.replace_original, true);
    assert.equal(
      late.replies[0]?.body.text,
      "Approved by Ada Owner: teamtest.shared.send",
    );
    const unchanged = await currentApproval(organizationId, id);
    assert.equal(unchanged.status, "approved");
    assert.equal(unchanged.resolvedBy, owner.userId);
    assert.equal(effects(organizationId).length, 1);
    // That genuinely different click is on the audit trail as a refused attempt.
    assert.deepEqual(await attempts(), [
      { action: "workspace.approval.reject", outcome: "CONFLICT" },
    ]);
  },
);

test(
  "a Slack click acts with the linked member's current permissions and nothing more",
  { skip },
  async () => {
    const organizationId = randomUUID();
    const owner = await createMember(t.platform, organizationId, "owner", {
      rolePermissions: teamRoles,
    });
    const editor = await createMember(t.platform, organizationId, "editor", {
      rolePermissions: teamRoles,
      name: "Grace Editor",
    });
    const editorSlack = slackUser();
    await linkSlack(editor, editorSlack);
    const shared = await currentApproval(
      organizationId,
      await requestApproval(organizationId),
    );
    const ownerOnly = await currentApproval(
      organizationId,
      await requestApproval(organizationId, "owner"),
    );
    const stillPending = async (id: string) =>
      assert.equal((await currentApproval(organizationId, id)).status, "pending");
    const refusedPrivately = (replies: SlackReply[], pattern: RegExp) => {
      assert.equal(replies.length, 1);
      assert.equal(replies[0]?.body.response_type, "ephemeral");
      assert.equal(replies[0]?.body.replace_original, false);
      assert.match(replies[0]!.body.text, pattern);
    };

    // Owner-only approvals: the editor's click is refused and recorded as a failed attempt.
    const ownerOnlyInbox = await deliver(
      workspaceFor(organizationId, roles),
      click(editorSlack, "approve", shared),
    );
    assert.equal(ownerOnlyInbox.response.status, 200);
    refusedPrivately(ownerOnlyInbox.replies, /do not have permission/);
    await stillPending(shared.id);
    const failures = await t.platform.db
      .select()
      .from(actionFailures)
      .where(
        and(
          eq(actionFailures.organizationId, organizationId),
          eq(actionFailures.action, "workspace.approval.approve"),
        ),
      );
    assert.equal(failures.length, 1);
    assert.equal(failures[0]?.outcome, "FORBIDDEN");
    assert.deepEqual(failures[0]?.actor, { kind: "user", id: editor.userId });

    const team = workspaceFor(organizationId, teamRoles);

    // Team approvals on: still limited to actions the editor role may perform.
    refusedPrivately(
      (await deliver(team, click(editorSlack, "approve", ownerOnly))).replies,
      /do not have permission/,
    );
    await stillPending(ownerOnly.id);

    // A card posted for another version, a forged version, an unknown approval.
    refusedPrivately(
      (
        await deliver(
          team,
          click(editorSlack, "approve", { id: shared.id, version: 7 }),
        )
      ).replies,
      /changed since the message was posted.*https:\/\/workspace\.test\/approvals/,
    );
    await stillPending(shared.id);
    refusedPrivately(
      (
        await deliver(
          team,
          click(editorSlack, "reject", { id: randomUUID(), version: 1 }),
        )
      ).replies,
      /no longer exists/,
    );

    // Slack accounts nobody linked, or linked in a different Slack team.
    const stranger = slackUser();
    refusedPrivately(
      (await deliver(team, click(stranger, "approve", shared))).replies,
      /not linked to a member of this workspace/,
    );
    const otherTeamMember = await createMember(
      t.platform,
      organizationId,
      "owner",
      { rolePermissions: teamRoles },
    );
    const otherTeamSlack = slackUser();
    await linkSlack(otherTeamMember, otherTeamSlack, "T0SOMEONEELSE");
    refusedPrivately(
      (await deliver(team, click(otherTeamSlack, "approve", shared))).replies,
      /not linked to a member of this workspace/,
    );

    // Two members claiming one Slack account: neither can act through it.
    const claimant = await createMember(t.platform, organizationId, "editor", {
      rolePermissions: teamRoles,
    });
    const contested = slackUser();
    await linkSlack(owner, contested);
    await linkSlack(claimant, contested);
    refusedPrivately(
      (await deliver(team, click(contested, "approve", shared))).replies,
      /More than one workspace member has linked this Slack account/,
    );
    await stillPending(shared.id);
    assert.deepEqual(effects(organizationId), []);

    // A member cannot link a Slack account on someone else's behalf: the
    // connection always belongs to whoever created it.
    const claimed = await linkSlack(editor, slackUser());
    assert.equal(claimed.ownerUserId, editor.userId);

    // The link follows the member: demoted, they lose approval access; with the
    // link disconnected or the membership gone, the Slack account is nobody.
    await setMembership(t.platform.db, organizationId, editor.userId, "viewer");
    refusedPrivately(
      (await deliver(team, click(editorSlack, "approve", shared))).replies,
      /do not have permission/,
    );
    await setMembership(t.platform.db, organizationId, editor.userId, null);
    refusedPrivately(
      (await deliver(team, click(editorSlack, "approve", shared))).replies,
      /not linked to a member of this workspace/,
    );
    await setMembership(t.platform.db, organizationId, editor.userId, "editor");

    // Restored as an editor, the same Slack account rejects the request.
    const rejected = await deliver(team, click(editorSlack, "reject", shared));
    assert.equal(rejected.replies[0]?.body.replace_original, true);
    assert.equal(
      rejected.replies[0]?.body.text,
      "Rejected by Grace Editor: teamtest.shared.send",
    );
    const final = await currentApproval(organizationId, shared.id);
    assert.equal(final.status, "rejected");
    assert.equal(final.resolvedBy, editor.userId);
    assert.equal(final.resolutionNote, "Rejected in Slack");
    assert.deepEqual(effects(organizationId), []);

    // Disconnecting the link ends it.
    const [link] = (
      (await call(t.platform, editor.principal)("workspace.connection.list", {
        provider: "slack",
      })) as unknown[]
    )
      .map((row) => WorkspaceConnectionView.parse(row))
      .filter((row) => row.externalAccountId === editorSlack);
    await call(t.platform, editor.principal)("workspace.connection.disconnect", {
      id: link!.id,
      expectedVersion: link!.version,
    });
    refusedPrivately(
      (await deliver(team, click(editorSlack, "approve", ownerOnly))).replies,
      /not linked to a member of this workspace/,
    );
  },
);

test(
  "a registered message shortcut runs as the linked member, and only for a linked member",
  { skip },
  async () => {
    const organizationId = randomUUID();
    const workspace = workspaceFor(organizationId, teamRoles);
    const editor = await createMember(t.platform, organizationId, "editor", {
      rolePermissions: teamRoles,
    });
    const editorSlack = slackUser();
    await linkSlack(editor, editorSlack);

    const seen: Array<{ shortcut: SlackMessageShortcut; actorId: string }> = [];
    const shortcuts: Record<string, SlackMessageShortcutHandler> = {
      save_message: async ({ shortcut, principal, execute }) => {
        seen.push({ shortcut, actorId: principal.actor.id });
        // The handler acts through the runtime as that member.
        const members = (await execute(
          "workspace.member.list",
          {},
          principal,
        )) as Array<{ id: string }>;
        assert.ok(members.some((member) => member.id === editor.userId));
        if (shortcut.text === "forbidden")
          throw new ActionError("FORBIDDEN", "internal detail not for Slack");
        return { text: `Saved ${shortcut.text.length} characters.` };
      },
    };
    const shortcut = (slackUserId: string, text: string) => ({
      type: "message_action",
      callback_id: "save_message",
      team: { id: TEAM, domain: "example" },
      user: { id: slackUserId },
      channel: { id: "C0123456789" },
      message: {
        ts: "1800000100.000200",
        thread_ts: "1800000000.000100",
        user: "U0AUTHOR00",
        text,
      },
      response_url: `https://hooks.slack.com/actions/${TEAM}/2/${randomUUID()}`,
    });

    const ok = await deliver(workspace, shortcut(editorSlack, "Remember this"), shortcuts);
    assert.equal(ok.response.status, 200);
    assert.deepEqual(ok.replies[0]?.body, {
      response_type: "ephemeral",
      replace_original: false,
      text: "Saved 13 characters.",
    });
    assert.deepEqual(seen, [
      {
        actorId: editor.userId,
        shortcut: {
          teamId: TEAM,
          teamDomain: "example",
          channelId: "C0123456789",
          messageTs: "1800000100.000200",
          threadTs: "1800000000.000100",
          authorId: "U0AUTHOR00",
          text: "Remember this",
          invokedBy: editorSlack,
        },
      },
    ]);

    // A refusal is reported in fixed words; the handler's own message stays private.
    const refused = await deliver(workspace, shortcut(editorSlack, "forbidden"), shortcuts);
    assert.equal(refused.response.status, 200);
    assert.equal(
      refused.replies[0]?.body.text,
      "You do not have permission to do this. Nothing was changed.",
    );

    // An unlinked Slack account never reaches the handler.
    const before = seen.length;
    const stranger = await deliver(workspace, shortcut(slackUser(), "Remember this"), shortcuts);
    assert.equal(stranger.response.status, 200);
    assert.match(stranger.replies[0]!.body.text, /not linked to a member/);
    assert.equal(seen.length, before);
  },
);
