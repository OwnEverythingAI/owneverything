import { createHash } from "node:crypto";
import { CalendarFeedDocument } from "@owneverything/contracts";
import type { ActionRuntime } from "@owneverything/core";
import { CALENDAR_FEED_SERVICE } from "./index.ts";

/** Requests per token in one window. Calendar clients usually poll hourly. */
export const FEED_REQUESTS_PER_WINDOW = 30;
export const FEED_WINDOW_MS = 60 * 60 * 1000;
const MAX_TRACKED = 10_000;

const notFound = () =>
  new Response("Not found\n", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });

/**
 * Driving adapter for `GET /api/calendar/feeds/<token>.ics` (ADR 0050). The
 * token is the only credential: it is never logged here, it selects exactly
 * one member's calendar, and every failure (malformed, revoked, rate limited,
 * member removed, access lost, request with a body) returns the same 404.
 * The host binds the workspace; nothing in the request chooses it.
 */
export function createCalendarFeedHandler(
  runtime: Pick<ActionRuntime, "execute">,
  options: { organizationId: string; now?: () => number },
) {
  const now = options.now ?? Date.now;
  const windows = new Map<string, { start: number; count: number }>();
  function allowed(key: string) {
    const at = now();
    const current = windows.get(key);
    if (!current || at - current.start >= FEED_WINDOW_MS) {
      if (windows.size >= MAX_TRACKED) windows.clear();
      windows.set(key, { start: at, count: 1 });
      return true;
    }
    current.count += 1;
    return current.count <= FEED_REQUESTS_PER_WINDOW;
  }
  return async (request: Request, token: string): Promise<Response> => {
    if (request.method !== "GET" && request.method !== "HEAD") return notFound();
    // A feed request never carries a body; refuse any before reading it.
    if (request.body || Number(request.headers.get("content-length") ?? "0") > 0)
      return notFound();
    const value = token.endsWith(".ics") ? token.slice(0, -4) : token;
    if (value.length > 200) return notFound();
    const key = createHash("sha256").update(value).digest("hex");
    if (!allowed(key)) return notFound();
    try {
      const document = CalendarFeedDocument.parse(
        await runtime.execute(
          "calendar.feed.read",
          { token: value },
          {
            organizationId: options.organizationId,
            actor: { kind: "service", id: CALENDAR_FEED_SERVICE },
            permissions: ["calendar:serve"],
          },
        ),
      );
      return new Response(request.method === "HEAD" ? null : document.ics, {
        status: 200,
        headers: {
          "Content-Type": "text/calendar; charset=utf-8",
          "Content-Disposition": 'inline; filename="calendar.ics"',
          "Cache-Control": "private, no-store",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch {
      return notFound();
    }
  };
}
