import { getWorkspace } from "@owneverything/host/server";
import { createCapturePublicHandler } from "@owneverything/mod-capture/public";
import {
  resolveCapturePublicBaseUrl,
  resolveCaptureTokenSecret,
} from "./platform.ts";

function unavailableResponse(): Response {
  return new Response("Capture is unavailable", {
    status: 503,
    headers: { "Cache-Control": "no-store" },
  });
}

export async function handleCapturePublicForm(
  request: Request,
  slug: string,
): Promise<Response> {
  const workspace = getWorkspace();
  if (!workspace) return unavailableResponse();
  const handler = createCapturePublicHandler(
    workspace.platform.db,
    workspace.platform.runtime,
    {
      organizationId: workspace.config.organizationId,
      tokenSecret: resolveCaptureTokenSecret(),
      publicBaseUrl: resolveCapturePublicBaseUrl(),
      ports: workspace.platform.ports,
    },
  );
  return handler.handleForm(request, slug);
}

export async function handleCapturePublicConfirm(
  request: Request,
  slug: string,
): Promise<Response> {
  const workspace = getWorkspace();
  if (!workspace) return unavailableResponse();
  const handler = createCapturePublicHandler(
    workspace.platform.db,
    workspace.platform.runtime,
    {
      organizationId: workspace.config.organizationId,
      tokenSecret: resolveCaptureTokenSecret(),
      publicBaseUrl: resolveCapturePublicBaseUrl(),
      ports: workspace.platform.ports,
    },
  );
  return handler.handleConfirm(request, slug);
}
