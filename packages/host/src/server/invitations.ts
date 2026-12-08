import { z } from "zod";
import { InviteToken } from "@owneverything/contracts";
import { AccessError } from "@owneverything/core/auth";
import { tokenHash } from "@owneverything/core/auth/team";
import { actionErrorResponse, readJson } from "./http.ts";
import type { Workspace } from "./workspace.ts";
const acceptance = z.strictObject({
  token: InviteToken,
  email: z.email().max(254),
  name: z.string().trim().min(1).max(100).optional(),
  password: z.string().min(12).max(128).optional(),
});
export async function handleInvitation(
  request: Request,
  workspace: Workspace,
) {
  try {
    if (!workspace)
      throw new AccessError(404, "Invitations require a configured workspace");
    if (request.headers.get("origin") !== workspace.config.baseURL)
      throw new AccessError(403, "Untrusted request origin");
    const input = acceptance.parse(await readJson(request));
    const current = await workspace.auth.api.getSession({
      headers: request.headers,
    });
    if (
      current &&
      current.session.policyVersion !== workspace.auth.policyVersion
    )
      throw new AccessError(
        401,
        "Sign in again: company sign-in policy changed",
      );
    if (!current && workspace.config.mode === "oidc")
      throw new AccessError(401, "Sign in with company SSO before accepting");
    if (
      current &&
      current.user.email.toLowerCase() !== input.email.toLowerCase()
    )
      throw new AccessError(403, "Sign in with the invited email address");
    const result = await workspace.platform.runtime.execute(
      "team.invitation.accept",
      {
        token: input.token,
        email: input.email,
        ...(current
          ? { userId: current.user.id }
          : { name: input.name, password: input.password }),
      },
      {
        organizationId: workspace.config.organizationId,
        actor: { kind: "service", id: "invitation-acceptance" },
        permissions: ["team:accept"],
      },
      `invitation:${tokenHash(input.token)}`,
    );
    return Response.json(
      { result },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return actionErrorResponse(error);
  }
}
