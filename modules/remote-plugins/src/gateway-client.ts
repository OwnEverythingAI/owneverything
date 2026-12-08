/**
 * A dependency-free client for the gateway (`POST /api/mcp`, ADR 0044) that a
 * JavaScript remote plugin can copy or import. Plugins in other languages send
 * the same JSON-RPC request: see docs/remote-plugins.md.
 */
export class GatewayError extends Error {
  /** `UNAUTHORIZED` after the run's lease ends or it is cancelled. */
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "GatewayError";
  }
}

const PROTOCOL_VERSION = "2025-06-18";

async function body(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!(response.headers.get("content-type") ?? "").includes("text/event-stream"))
    return JSON.parse(text);
  // A streamable HTTP response: the JSON-RPC reply is the last `data:` line.
  const data = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim());
  return JSON.parse(data.at(-1) ?? "null");
}

/**
 * Calls one tool. Read actions take their input directly; agent-invocable
 * mutations take `{ retryKey, input }`. Returns the action's result.
 */
export async function callGatewayTool(
  gatewayUrl: string,
  credential: string,
  name: string,
  args: Record<string, unknown>,
  fetcher: typeof fetch = fetch,
): Promise<unknown> {
  const response = await fetcher(gatewayUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${credential}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 401)
    throw new GatewayError("UNAUTHORIZED", "The run credential is not valid");
  if (!response.ok)
    throw new GatewayError("HTTP", `Gateway responded ${response.status}`);
  const reply = (await body(response)) as {
    result?: { isError?: boolean; content?: { type: string; text: string }[] };
    error?: { message?: string };
  };
  if (reply.error)
    throw new GatewayError("PROTOCOL", reply.error.message ?? "Protocol error");
  const text = reply.result?.content?.[0]?.text ?? "null";
  if (reply.result?.isError) {
    const [code, ...rest] = text.split(": ");
    throw new GatewayError(code ?? "ERROR", rest.join(": "));
  }
  return JSON.parse(text);
}
