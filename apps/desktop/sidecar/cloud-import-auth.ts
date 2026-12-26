import { z } from "zod";
import { normalizeWorkspaceOrigin } from "./workspace-client.ts";

export interface CloudImportExchange {
  readonly cloudApiUrl: string;
  readonly redirectUri: string;
  readonly code: string;
  readonly codeVerifier: string;
}

const authorization = z.object({
  workspaceId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  workspaceName: z.string().trim().min(1).max(256),
  workspaceUrl: z.string().url(),
  ownerEmail: z.string().email(),
  importToken: z.string().regex(/^oe_import_[A-Za-z0-9_-]{43}$/),
  expiresAt: z.string().datetime(),
});

/** Only the native host can request a grant. Never forward it to the renderer. */
export async function exchangeCloudImport(
  input: CloudImportExchange,
  fetchFn: typeof fetch = globalThis.fetch,
) {
  const { cloudApiUrl, ...body } = input;
  const origin = normalizeWorkspaceOrigin(cloudApiUrl);
  if (!origin.startsWith("https://")) throw new Error("Cloud requires HTTPS.");
  const response = await fetchFn(origin + "/api/desktop/import/exchange", {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    throw new Error(
      "Cloud could not confirm this move. Sign in and choose a new workspace again.",
    );
  }
  const result = authorization.safeParse(
    await response.json().catch(() => null),
  );
  if (!result.success || Date.parse(result.data.expiresAt) <= Date.now()) {
    throw new Error(
      "Cloud returned an invalid or expired import authorization.",
    );
  }
  const { workspaceUrl, ...grant } = result.data;
  const target = normalizeWorkspaceOrigin(workspaceUrl);
  if (!target.startsWith("https://") || target === origin) {
    throw new Error("Cloud returned an invalid workspace address.");
  }
  return { ...grant, workspaceUrl: target };
}
