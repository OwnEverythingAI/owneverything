import { z } from "zod";
export type GoogleConfig = {
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
};
export class GoogleFailure extends Error {
  constructor(readonly status: number) {
    super(`Google request failed (${status})`);
  }
}
export async function googleJson(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit = {},
  signal?: AbortSignal,
): Promise<unknown> {
  const response = await fetcher(url, {
    ...init,
    redirect: "error",
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(20000)])
      : AbortSignal.timeout(20000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new GoogleFailure(response.status);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty Google response");
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 3 * 1024 * 1024) {
        await reader.cancel();
        throw new Error("Google response exceeds limit");
      }
      parts.push(value);
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } finally {
    reader.releaseLock();
  }
}
export const TokenResponse = z.object({
  access_token: z.string().min(1).max(8000),
  refresh_token: z.string().max(8000).optional(),
  scope: z.string().optional(),
});
export async function googleToken(
  config: GoogleConfig,
  fields: Record<string, string>,
  signal?: AbortSignal,
) {
  return TokenResponse.parse(
    await googleJson(
      config.fetch ?? fetch,
      "https://oauth2.googleapis.com/token",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          ...fields,
        }),
      },
      signal,
    ),
  );
}
export async function googleProfile(
  config: GoogleConfig,
  token: string,
  signal?: AbortSignal,
) {
  return z
    .object({ emailAddress: z.email(), historyId: z.string().regex(/^\d+$/) })
    .parse(
      await googleJson(
        config.fetch ?? fetch,
        "https://gmail.googleapis.com/gmail/v1/users/me/profile",
        { headers: { Authorization: `Bearer ${token}` } },
        signal,
      ),
    );
}
