import { getWorkspace } from "./workspace.ts";
import { handleDocumentFileGet } from "./document-files.ts";
import { handleLocalObjectStorage } from "./local-storage.ts";
import { handleAction } from "./http.ts";
import { handleExternalApps } from "./external-apps.ts";
import { handleInvitation } from "./invitations.ts";
import { healthResponse } from "./health.ts";
import { liveEventHandlers } from "./live-events.ts";
import { handleSetup } from "./setup.ts";
import { handleSlackInteraction } from "./slack-interactions.ts";
import { handleSuppressionReconcile } from "./suppressions.ts";
import { handleTick } from "./tick.ts";
import {
  handleUiPluginAction,
  handleUiPluginFrame,
  handleUiPluginNotFound,
} from "./ui-plugins.ts";
import { handlePublicUnsubscribe } from "./unsubscribe.ts";

type Handler = (context: { request: Request }) => Promise<Response>;

/**
 * Server route handlers. Mount each in a route file as
 * `createFileRoute('/api/...')({ server: { handlers } })` so the route stays
 * server-only and is pruned from the browser route tree.
 */
export const actionHandlers: { POST: Handler } = {
  POST: ({ request }) => handleAction(request, getWorkspace()),
};

export const documentFileHandlers: { GET: Handler; POST: Handler } = {
  GET: ({ request }) =>
    handleDocumentFileGet(
      request,
      getWorkspace(),
      new URL(request.url).searchParams.get("id") ?? "",
    ),
  POST: ({ request }) => handleAction(request, getWorkspace(), true),
};

export const documentFileGetHandler: (context: {
  request: Request;
  params: { id: string };
}) => Promise<Response> = ({ request, params }) =>
  handleDocumentFileGet(request, getWorkspace(), params.id);

export const documentFileItemHandlers: {
  GET: (context: { request: Request; params: { id: string } }) => Promise<Response>;
} = {
  GET: documentFileGetHandler,
};

export const invitationHandlers: { POST: Handler } = {
  POST: ({ request }) => handleInvitation(request, getWorkspace()),
};

export const setupHandlers: { POST: Handler } = {
  POST: ({ request }) => handleSetup(request, getWorkspace()),
};

export const externalAppHandlers: { POST: Handler } = {
  POST: ({ request }) => handleExternalApps(request, getWorkspace()),
};

/** Unauthenticated readiness probe used by containers and Compose. */
export const healthHandlers: { GET: () => Promise<Response> } = {
  GET: () => healthResponse(getWorkspace),
};

/**
 * Signed scale-to-zero heartbeat (ADR 0063). Answers 503 until
 * `OWNEVERYTHING_TICK_SECRET` is set.
 */
export const tickHandlers: { POST: Handler } = {
  POST: ({ request }) => handleTick(request, getWorkspace()),
};

/**
 * Signed suppression reconciliation endpoint (`POST /api/internal/suppressions/reconcile`).
 * Answers 503 until `OWNEVERYTHING_TICK_SECRET` is set.
 */
export const suppressionReconcileHandlers: { POST: Handler } = {
  POST: ({ request }) => handleSuppressionReconcile(request, getWorkspace()),
};

/**
 * Signed Slack interactivity for approval cards (ADR 0063). Answers 503 until
 * `OWNEVERYTHING_SLACK_SIGNING_SECRET` is set. Mount `handleSlackInteraction`
 * yourself to register message shortcut handlers.
 */
export const slackInteractionHandlers: { POST: Handler } = {
  POST: ({ request }) => handleSlackInteraction(request, getWorkspace()),
};

type TokenHandler = (context: {
  request: Request;
  params: { token: string };
}) => Promise<Response>;

export const publicUnsubscribeHandlers: {
  GET: TokenHandler;
  HEAD: TokenHandler;
  POST: TokenHandler;
} = {
  GET: ({ request, params }) =>
    handlePublicUnsubscribe(request, getWorkspace(), params.token),
  HEAD: ({ request, params }) =>
    handlePublicUnsubscribe(request, getWorkspace(), params.token),
  POST: ({ request, params }) =>
    handlePublicUnsubscribe(request, getWorkspace(), params.token),
};

export const localStorageHandlers: {
  GET: TokenHandler;
  HEAD: TokenHandler;
  PUT: TokenHandler;
} = {
  GET: ({ request, params }) =>
    handleLocalObjectStorage(request, getWorkspace(), params.token),
  HEAD: ({ request, params }) =>
    handleLocalObjectStorage(request, getWorkspace(), params.token),
  PUT: ({ request, params }) =>
    handleLocalObjectStorage(request, getWorkspace(), params.token),
};

const authHandler: Handler = async ({ request }) => {
  const workspace = getWorkspace();
  const response = workspace
    ? await workspace.auth.handler(request)
    : new Response("Authentication is disabled in demo mode", { status: 404 });
  response.headers.set("Cache-Control", "no-store");
  return response;
};

export const authHandlers: { GET: Handler; POST: Handler } = {
  GET: authHandler,
  POST: authHandler,
};

export const uiPluginFrameHandlers: {
  GET: (context: {
    request: Request;
    params: { pluginId: string; revisionId: string };
  }) => Promise<Response>;
} = {
  GET: ({ request, params }) =>
    handleUiPluginFrame(request, getWorkspace(), params),
};

export const uiPluginActionHandlers: {
  POST: (context: {
    request: Request;
    params: { pluginId: string };
  }) => Promise<Response>;
} = {
  POST: ({ request, params }) =>
    handleUiPluginAction(request, getWorkspace(), params),
};

export const uiPluginNotFoundHandlers: {
  GET: () => Response;
  POST: () => Response;
  PUT: () => Response;
  DELETE: () => Response;
  HEAD: () => Response;
} = {
  GET: handleUiPluginNotFound,
  POST: handleUiPluginNotFound,
  PUT: handleUiPluginNotFound,
  DELETE: handleUiPluginNotFound,
  HEAD: handleUiPluginNotFound,
};

export { liveEventHandlers };
