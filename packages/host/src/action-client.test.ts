import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ActionFailure, executeAction } from "./action-client.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("executeAction", () => {
  it("returns JSON result and sends Accept: application/json", async () => {
    let seenAccept: string | null = null;
    globalThis.fetch = (async (_url, init) => {
      const headers = new Headers(init?.headers);
      seenAccept = headers.get("accept");
      return new Response(JSON.stringify({ result: { id: "task_1" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const result = await executeAction("projects.task.get", { id: "task_1" });
    assert.deepEqual(result, { id: "task_1" });
    assert.equal(seenAccept, "application/json");
  });

  it("throws ActionFailure with JSON error message and HTTP status on API errors", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "Task not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    await assert.rejects(
      () => executeAction("projects.task.get", { id: "missing" }),
      (err: unknown) => {
        assert.ok(err instanceof ActionFailure);
        assert.equal(err.status, 404);
        assert.equal(err.message, "Task not found");
        return true;
      },
    );
  });

  it("throws a clean ActionFailure instead of a raw JSON SyntaxError on HTML proxy 502/503 responses", async () => {
    globalThis.fetch = (async () =>
      new Response("<!doctype html><html><body>502 Bad Gateway</body></html>", {
        status: 502,
        statusText: "Bad Gateway",
        headers: { "Content-Type": "text/html; charset=utf-8" },
      })) as typeof fetch;

    await assert.rejects(
      () => executeAction("projects.task.get", { id: "task_1" }),
      (err: unknown) => {
        assert.ok(err instanceof ActionFailure);
        assert.equal(err.status, 502);
        assert.match(err.message, /temporarily unavailable \(HTTP 502\)/i);
        assert.doesNotMatch(err.message, /Unexpected token/i);
        return true;
      },
    );
  });

  it("throws ActionFailure when a 200 response unexpectedly returns HTML instead of JSON", async () => {
    globalThis.fetch = (async () =>
      new Response("<!doctype html><html><body>Login</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      })) as typeof fetch;

    await assert.rejects(
      () => executeAction("projects.task.get", { id: "task_1" }),
      (err: unknown) => {
        assert.ok(err instanceof ActionFailure);
        assert.equal(err.status, 200);
        assert.match(err.message, /non-JSON response/i);
        return true;
      },
    );
  });
});
