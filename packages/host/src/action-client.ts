function fallbackHttpErrorMessage(status: number, statusText: string): string {
  if (status === 502 || status === 503 || status === 504) {
    return `The workspace server is temporarily unavailable (HTTP ${status}). Please retry.`;
  }
  const suffix = statusText.trim() ? ` ${statusText.trim()}` : "";
  return `Unable to complete the action (HTTP ${status}${suffix}).`;
}

function tryParseJsonRecord(text: string): Record<string, unknown> | null {
  if (!text.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/** Where the Owen preview page keeps its "slow loading" switch. */
export const PREVIEW_SLOW_KEY = "oe:preview-slow-ms";

/**
 * Preview aid, not a product feature: on a loopback address, hold each action
 * back by the stored number of milliseconds so waiting states stay on screen.
 * Remove this with the Owen preview page.
 */
async function previewDelay(): Promise<void> {
  if (typeof window === "undefined") return;
  if (!["127.0.0.1", "localhost", "[::1]"].includes(window.location.hostname))
    return;
  let ms = 0;
  try {
    ms = Number(window.localStorage.getItem(PREVIEW_SLOW_KEY) ?? 0);
  } catch {
    return;
  }
  if (Number.isFinite(ms) && ms > 0)
    await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10_000)));
}

export async function executeAction(
  action: string,
  input: unknown,
  idempotencyKey?: string,
): Promise<unknown> {
  await previewDelay();
  const response = await fetch(
    action.startsWith("documents.file.")
      ? "/api/document-files"
      : "/api/actions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ action, input, idempotencyKey }),
    },
  );
  const rawBody = await response.text();
  const body = tryParseJsonRecord(rawBody);
  if (!response.ok) {
    const message =
      typeof body?.["error"] === "string" && body["error"].trim().length > 0
        ? body["error"]
        : fallbackHttpErrorMessage(response.status, response.statusText);
    throw new ActionFailure(message, response.status);
  }
  if (!body) {
    throw new ActionFailure(
      "Received an unexpected non-JSON response from the server. Please retry.",
      response.status,
    );
  }
  return body["result"];
}

/**
 * A refused action. `status` is the HTTP status of the answer, so a page can
 * tell a missing record (404) or a refused read (403) from any other failure
 * with `isUnavailable` from `@owneverything/core/web`.
 */
export class ActionFailure extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ActionFailure";
    this.status = status;
  }
}
