// Plain JSON-RPC over the HTTP MCP transport, using nothing but Node's fetch.
export function mcpClient(url, credential) {
  let id = 0;
  async function rpc(method, params) {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${credential}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    if (response.status !== 200)
      throw new Error(`${method} returned HTTP ${response.status}`);
    const text = await response.text();
    const json = (response.headers.get("content-type") ?? "").includes(
      "event-stream",
    )
      ? JSON.parse(
          text
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .at(-1)
            .slice(5),
        )
      : JSON.parse(text);
    if (json.error) throw new Error(`${method}: ${json.error.message}`);
    return json.result;
  }
  return {
    async toolsFull() {
      return (await rpc("tools/list", {})).tools;
    },
    async tools() {
      return (await rpc("tools/list", {})).tools.map((tool) => tool.name);
    },
    async rawCall(name, args) {
      const result = await rpc("tools/call", { name, arguments: args });
      const text = result?.content?.[0]?.text ?? "null";
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
      return {
        result,
        text,
        parsed,
        structuredContent: result?.structuredContent ?? null,
        isError: Boolean(result?.isError),
      };
    },
    async call(name, args) {
      const out = await this.rawCall(name, args);
      if (out.isError) throw new Error(`${name}: ${out.text}`);
      return out.structuredContent ?? out.parsed;
    },
  };
}
