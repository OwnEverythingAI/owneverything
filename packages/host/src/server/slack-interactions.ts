import { z } from "zod";
import {
  WorkspaceApproval,
  filterPermissionsByEnabledApps,
} from "@owneverything/contracts";
import {
  ActionError,
  listEnabledAppIds,
  resolveLinkedMember,
  verifyTimestampedHmac,
  workspaceMemberNames,
  type ActionRuntime,
  type Principal,
} from "@owneverything/core";
import { PayloadTooLargeError, readBoundedBytes } from "./hooks.ts";
import {
  SLACK_APPROVAL_ACTIONS,
  decodeApprovalCardValue,
  slackResolvedApprovalCard,
  type SlackMessage,
} from "./slack-approvals.ts";
import type { Workspace } from "./workspace.ts";

/** Slack's own limit for interaction payloads is far below this. */
export const MAX_SLACK_INTERACTION_BYTES = 256 * 1024;
/** Slack only issues `response_url`s on these hosts; nothing else is ever fetched. */
const RESPONSE_URL_HOSTS = new Set(["hooks.slack.com", "hooks.slack-gov.com"]);
const RESPONSE_TIMEOUT_MS = 5_000;

const noStore = { "Cache-Control": "no-store" };
const SlackId = z.string().regex(/^[A-Z0-9]{2,32}$/);
const SlackTs = z.string().regex(/^\d{1,12}\.\d{1,9}$/);

const Envelope = z.looseObject({
  type: z.string().min(1).max(60),
  api_app_id: z.string().max(60).optional(),
  team: z
    .looseObject({ id: SlackId, domain: z.string().max(200).optional() })
    .nullish(),
  user: z.looseObject({ id: SlackId, team_id: SlackId.optional() }),
  response_url: z.string().max(2000).optional(),
});
const BlockActions = z.looseObject({
  actions: z
    .array(
      z.looseObject({
        action_id: z.string().min(1).max(255),
        value: z.string().max(2000).optional(),
        action_ts: z.string().max(40).optional(),
      }),
    )
    .min(1)
    .max(25),
});
const MessageAction = z.looseObject({
  callback_id: z.string().min(1).max(255),
  channel: z.looseObject({ id: SlackId }),
  message: z.looseObject({
    ts: SlackTs,
    thread_ts: SlackTs.optional(),
    user: z.string().max(100).optional(),
    text: z.string().max(40_000).optional(),
  }),
});

/** A message the member chose with a Slack message shortcut. */
export interface SlackMessageShortcut {
  teamId: string;
  /** The workspace subdomain Slack reported, for building a link to the message. */
  teamDomain: string | null;
  channelId: string;
  messageTs: string;
  /** The root of the thread the message belongs to; equal to `messageTs` for a root message. */
  threadTs: string;
  /** Slack user ID of the message's author, when Slack names one. */
  authorId: string | null;
  text: string;
  /** Slack user ID of the member who ran the shortcut. */
  invokedBy: string;
}

/**
 * Handles one message shortcut for a linked member. It acts only through
 * `execute` with `principal`, so the member's current permissions and the
 * usual retry keys apply. The returned text is shown to that member alone.
 * Throw an `ActionError` to refuse.
 */
export type SlackMessageShortcutHandler = (input: {
  shortcut: SlackMessageShortcut;
  principal: Principal;
  execute: ActionRuntime["execute"];
}) => Promise<{ text: string }>;

export interface SlackInteractionsOptions {
  /** Defaults to `OWNEVERYTHING_SLACK_SIGNING_SECRET`. */
  signingSecret?: string | undefined;
  /** When set, only this Slack team is accepted. Defaults to `OWNEVERYTHING_SLACK_TEAM_ID`. */
  teamId?: string | undefined;
  /** When set, only this Slack app is accepted. Defaults to `OWNEVERYTHING_SLACK_APP_ID`. */
  appId?: string | undefined;
  /** Message shortcut handlers by Slack `callback_id`, supplied by the composition root. */
  shortcuts?: Readonly<Record<string, SlackMessageShortcutHandler>>;
  fetch?: typeof fetch;
  now?: () => number;
}

type ConfiguredWorkspace = NonNullable<Workspace>;

function refuse(status: number, error: string, headers: HeadersInit = {}) {
  return Response.json(
    { error },
    { status, headers: { ...noStore, ...headers } },
  );
}
/** Slack reads only the status of an acknowledgement; the visible reply goes to `response_url`. */
const acknowledged = () =>
  new Response(null, { status: 200, headers: noStore });

/** Best effort: a reply that cannot be delivered never undoes or fails the action. */
async function respond(
  responseUrl: string | undefined,
  message: Record<string, unknown>,
  fetcher: typeof fetch,
): Promise<void> {
  if (!responseUrl) return;
  let url: URL;
  try {
    url = new URL(responseUrl);
  } catch {
    return;
  }
  if (url.protocol !== "https:" || !RESPONSE_URL_HOSTS.has(url.hostname))
    return;
  try {
    const response = await fetcher(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(RESPONSE_TIMEOUT_MS),
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(message),
    });
    await response.body?.cancel();
  } catch {
    // The member can still see the outcome in the Approvals Inbox.
  }
}

const onlyYou = (text: string) => ({
  response_type: "ephemeral",
  replace_original: false,
  text,
});
const replaceCard = (card: SlackMessage) => ({
  replace_original: true,
  text: card.text,
  blocks: card.blocks,
});

/** Fixed wording per outcome; action error text and provider payloads are never echoed. */
function refusalText(error: unknown, inboxUrl: string): string | null {
  if (error instanceof z.ZodError)
    return `This request could not be resolved from Slack. Review it in the Approvals Inbox: ${inboxUrl}`;
  if (!(error instanceof ActionError)) return null;
  switch (error.code) {
    case "FORBIDDEN":
      return "You do not have permission to resolve this request. Nothing was changed.";
    case "NOT_FOUND":
      return "This request no longer exists, or you do not have access to what it acts on. Nothing was changed.";
    case "CONFLICT":
      return `This request changed since the message was posted. Review it in the Approvals Inbox: ${inboxUrl}`;
    case "INVALID_INPUT":
      return `This request could not be resolved from Slack. Review it in the Approvals Inbox: ${inboxUrl}`;
  }
}

async function linkedPrincipal(
  workspace: ConfiguredWorkspace,
  teamId: string,
  slackUserId: string,
): Promise<{ principal: Principal } | { refusal: string }> {
  const organizationId = workspace.config.organizationId;
  const member = await resolveLinkedMember(workspace.platform.db, organizationId, {
    provider: "slack",
    teamId,
    userId: slackUserId,
  });
  if (member.status === "ambiguous")
    return {
      refusal:
        "More than one workspace member has linked this Slack account, so it cannot be used to act here. Nothing was changed.",
    };
  if (member.status !== "linked" || !workspace.rolePermissions)
    return {
      refusal:
        "Your Slack account is not linked to a member of this workspace. Nothing was changed.",
    };
  const enabledApps = await listEnabledAppIds(
    workspace.platform.db,
    organizationId,
  );
  return {
    principal: {
      organizationId,
      actor: { kind: "user", id: member.userId },
      // The role is read from current membership; a demoted member loses access at once.
      permissions: filterPermissionsByEnabledApps(
        workspace.rolePermissions[member.role],
        enabledApps,
      ),
    },
  };
}

async function resolvedCard(
  workspace: ConfiguredWorkspace,
  approval: WorkspaceApproval,
  inboxUrl: string,
  resolutionAction?: "approve" | "reject" | "veto" | "run_now",
): Promise<SlackMessage> {
  const [resolver] = approval.resolvedBy
    ? await workspaceMemberNames(
        workspace.platform.db,
        workspace.config.organizationId,
        [approval.resolvedBy],
      )
    : [];
  return slackResolvedApprovalCard(approval, {
    resolverName: resolver?.name ?? null,
    inboxUrl,
    ...(resolutionAction ? { resolutionAction } : {}),
  });
}

/**
 * `POST /api/slack/interactions` (ADR 0063): Slack interactivity for one
 * workspace. Requests are authenticated against the exact bytes received with
 * Slack's `v0` signature and the configured signing secret, then:
 *
 * - **Approve / Reject on an approval card** resolve that approval through
 *   `workspace.approval.approve` or `.reject` as the workspace member who
 *   linked the clicking Slack account, with the member's current role
 *   permissions and the approval version the card was posted for. The card is
 *   replaced with the outcome. Refusals are shown to the clicking person only.
 * - **Message shortcuts** are passed to the handler the composition root
 *   registered for their `callback_id`, again as the linked member.
 * - Everything else is acknowledged and ignored.
 *
 * A repeated delivery of the same click reuses its retry key, so it resolves
 * nothing twice. Slack's link buttons (the card's "Review or edit") also send
 * an interaction; it is acknowledged and changes nothing.
 */
export async function handleSlackInteraction(
  request: Request,
  workspace: Workspace,
  options: SlackInteractionsOptions = {},
): Promise<Response> {
  if (request.method !== "POST")
    return refuse(405, "Method not allowed", { Allow: "POST" });
  const signingSecret = (
    options.signingSecret ?? process.env["OWNEVERYTHING_SLACK_SIGNING_SECRET"]
  )?.trim();
  if (!signingSecret || signingSecret.length < 16)
    return refuse(503, "Slack interactions are not configured");
  if (
    !request.headers
      .get("content-type")
      ?.startsWith("application/x-www-form-urlencoded")
  )
    return refuse(415, "Form-encoded payload required");

  let rawBody: Buffer;
  try {
    rawBody = await readBoundedBytes(request, MAX_SLACK_INTERACTION_BYTES);
  } catch (error) {
    return error instanceof PayloadTooLargeError
      ? refuse(413, "Payload too large")
      : refuse(400, "Unable to read request");
  }
  if (
    !verifyTimestampedHmac({
      scheme: "v0",
      secret: signingSecret,
      timestamp: request.headers.get("x-slack-request-timestamp"),
      signature: request.headers.get("x-slack-signature"),
      rawBody,
      nowMs: (options.now ?? Date.now)(),
    })
  )
    return refuse(401, "Invalid Slack signature");
  if (!workspace) return refuse(503, "Workspace is not configured");

  let json: unknown;
  try {
    json = JSON.parse(
      new URLSearchParams(rawBody.toString("utf8")).get("payload") ?? "",
    );
  } catch {
    return refuse(400, "Invalid Slack interaction payload");
  }
  const envelope = Envelope.safeParse(json);
  if (!envelope.success) return refuse(400, "Invalid Slack interaction payload");
  const payload = envelope.data;
  const teamId = payload.team?.id ?? payload.user.team_id;
  if (!teamId) return refuse(400, "Invalid Slack interaction payload");
  const boundTeam = (
    options.teamId ?? process.env["OWNEVERYTHING_SLACK_TEAM_ID"]
  )?.trim();
  const boundApp = (
    options.appId ?? process.env["OWNEVERYTHING_SLACK_APP_ID"]
  )?.trim();
  if (
    (boundTeam && boundTeam !== teamId) ||
    (boundApp && boundApp !== payload.api_app_id)
  )
    return refuse(403, "Slack installation mismatch");

  const fetcher = options.fetch ?? fetch;
  const inboxUrl = new URL("/approvals", workspace.config.baseURL).toString();
  const tell = (text: string) =>
    respond(payload.response_url, onlyYou(text), fetcher);

  try {
    if (payload.type === "block_actions") {
      const parsed = BlockActions.safeParse(json);
      if (!parsed.success) return refuse(400, "Invalid Slack interaction payload");
      const click = parsed.data.actions.find(
        (action) =>
          action.action_id === SLACK_APPROVAL_ACTIONS.approve ||
          action.action_id === SLACK_APPROVAL_ACTIONS.reject ||
          action.action_id === SLACK_APPROVAL_ACTIONS.veto ||
          action.action_id === SLACK_APPROVAL_ACTIONS.runNow,
      );
      // Other apps' buttons and the card's own link button need no work.
      if (!click) return acknowledged();
      const target = decodeApprovalCardValue(click.value);
      const actionTs = SlackTs.safeParse(click.action_ts);
      if (!target || !actionTs.success)
        return refuse(400, "Invalid Slack interaction payload");

      const actionSpec =
        click.action_id === SLACK_APPROVAL_ACTIONS.approve
          ? ({
              command: "workspace.approval.approve",
              note: "Approved in Slack",
              keyKind: "approve",
              resolutionAction: "approve",
            } as const)
          : click.action_id === SLACK_APPROVAL_ACTIONS.reject
            ? ({
                command: "workspace.approval.reject",
                note: "Rejected in Slack",
                keyKind: "reject",
                resolutionAction: "reject",
              } as const)
            : click.action_id === SLACK_APPROVAL_ACTIONS.veto
              ? ({
                  command: "workspace.approval.veto",
                  note: "Vetoed in Slack",
                  keyKind: "veto",
                  resolutionAction: "veto",
                } as const)
              : ({
                  command: "workspace.approval.runNow",
                  note: "Executed immediately in Slack",
                  keyKind: "run_now",
                  resolutionAction: "run_now",
                } as const);

      const linked = await linkedPrincipal(workspace, teamId, payload.user.id);
      if ("refusal" in linked) {
        await tell(`${linked.refusal} Review the request in the Approvals Inbox: ${inboxUrl}`);
        return acknowledged();
      }
      let approval: WorkspaceApproval;
      try {
        approval = WorkspaceApproval.parse(
          await workspace.platform.runtime.execute(
            actionSpec.command,
            {
              id: target.id,
              expectedVersion: target.expectedVersion,
              note: actionSpec.note,
            },
            linked.principal,
            // One key per click: a redelivered click replays its recorded result.
            `slack:${teamId}:${payload.user.id}:${actionTs.data}:${actionSpec.keyKind}:${target.id}`,
          ),
        );
      } catch (error) {
        const text = refusalText(error, inboxUrl);
        if (text === null) throw error;
        // Someone else got there first: show everyone the outcome instead of stale buttons.
        if (error instanceof ActionError && error.code === "CONFLICT") {
          const current = await workspace.platform.runtime
            .execute("workspace.approval.get", { id: target.id }, linked.principal)
            .then((value) => WorkspaceApproval.parse(value))
            .catch(() => null);
          if (
            current &&
            current.status !== "pending" &&
            current.status !== "pending_veto"
          ) {
            await respond(
              payload.response_url,
              replaceCard(await resolvedCard(workspace, current, inboxUrl)),
              fetcher,
            );
            return acknowledged();
          }
        }
        await tell(text);
        return acknowledged();
      }
      await respond(
        payload.response_url,
        replaceCard(
          await resolvedCard(
            workspace,
            approval,
            inboxUrl,
            actionSpec.resolutionAction,
          ),
        ),
        fetcher,
      );
      return acknowledged();
    }

    if (payload.type === "message_action") {
      const parsed = MessageAction.safeParse(json);
      if (!parsed.success) return refuse(400, "Invalid Slack interaction payload");
      const { callback_id, channel, message } = parsed.data;
      const handler = options.shortcuts?.[callback_id];
      if (!handler || !Object.hasOwn(options.shortcuts!, callback_id)) {
        await tell("This shortcut is not available in this workspace.");
        return acknowledged();
      }
      const linked = await linkedPrincipal(workspace, teamId, payload.user.id);
      if ("refusal" in linked) {
        await tell(linked.refusal);
        return acknowledged();
      }
      try {
        const result = await handler({
          shortcut: {
            teamId,
            teamDomain: payload.team?.domain ?? null,
            channelId: channel.id,
            messageTs: message.ts,
            threadTs: message.thread_ts ?? message.ts,
            authorId: message.user ?? null,
            text: message.text ?? "",
            invokedBy: payload.user.id,
          },
          principal: linked.principal,
          execute: workspace.platform.runtime.execute.bind(
            workspace.platform.runtime,
          ),
        });
        await tell(result.text.slice(0, 3000));
      } catch (error) {
        if (!(error instanceof ActionError) && !(error instanceof z.ZodError))
          throw error;
        await tell(
          error instanceof ActionError && error.code === "FORBIDDEN"
            ? "You do not have permission to do this. Nothing was changed."
            : "This could not be completed from Slack. Nothing was changed.",
        );
      }
      return acknowledged();
    }

    return acknowledged();
  } catch {
    // A 5xx asks a forwarding control plane to retry; retry keys make that safe.
    console.error("Slack interaction could not be processed");
    return refuse(503, "Slack interaction could not be processed");
  }
}
