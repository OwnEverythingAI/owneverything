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
    throw new Error(body.error ?? "Unable to complete the action");
  return body.result;
}
