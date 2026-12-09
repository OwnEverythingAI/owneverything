export async function executeAction(
  action: string,
  input: unknown,
  idempotencyKey?: string,
): Promise<unknown> {
  const response = await fetch(
    action.startsWith("documents.file.")
      ? "/api/document-files"
      : "/api/actions",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, input, idempotencyKey }),
    },
  );
  const body = await response.json();
  if (!response.ok)
    throw new ActionFailure(
      body.error ?? "Unable to complete the action",
      response.status,
    );
  return body.result;
}

/**
 * A refused action. `status` is the HTTP status of the answer, so a page can
 * tell a missing record (404) or a refused read (403) from any other failure
 * with `isUnavailable` from `@owneverything/core/web`.
 */
class ActionFailure extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ActionFailure";
    this.status = status;
  }
}
