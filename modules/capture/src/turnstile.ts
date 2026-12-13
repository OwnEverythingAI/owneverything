import { safeOutboundFetch } from "@owneverything/core";

export type TurnstileFetcher = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

const TURNSTILE_VERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TURNSTILE_TIMEOUT_MS = 4_000;

export async function verifyTurnstileToken(params: {
  secretKey: string;
  token: string;
  remoteIp?: string;
  fetcher?: TurnstileFetcher;
}): Promise<{ ok: boolean; errorCodes?: string[] }> {
  const token = params.token.trim();
  if (!token || token.length > 4096) {
    return { ok: false, errorCodes: ["missing-input-response"] };
  }
  const body = new URLSearchParams();
  body.set("secret", params.secretKey);
  body.set("response", token);
  if (params.remoteIp && params.remoteIp !== "untrusted-direct") {
    body.set("remoteip", params.remoteIp);
  }

  const fetcher = params.fetcher ?? safeOutboundFetch;
  try {
    const response = await fetcher(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
      signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
    });
    if (!response.ok) {
      return { ok: false, errorCodes: [`http-${response.status}`] };
    }
    const data = (await response.json()) as {
      success?: unknown;
      "error-codes"?: unknown;
    };
    if (data?.success === true) {
      return { ok: true };
    }
    const errorCodes = Array.isArray(data?.["error-codes"])
      ? data["error-codes"].filter((x): x is string => typeof x === "string")
      : ["verification-failed"];
    return { ok: false, errorCodes };
  } catch {
    return { ok: false, errorCodes: ["verification-error"] };
  }
}
