// A remote plugin used by tests. It depends on nothing but Node: it reads one
// invocation on stdin and speaks plain JSON-RPC to the gateway with fetch, as a
// plugin written in any language would. `input.mode` selects the behaviour.
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const invocation = JSON.parse(raw);
const { runId, gatewayUrl, credential, input } = invocation;

async function call(name, args) {
  const response = await fetch(gatewayUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${credential}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  if (response.status !== 200) return { status: response.status };
  const text = await response.text();
  const json = (response.headers.get("content-type") ?? "").includes("event-stream")
    ? JSON.parse(text.split("\n").filter((l) => l.startsWith("data:")).at(-1).slice(5))
    : JSON.parse(text);
  const content = json.result?.content?.[0]?.text ?? "null";
  return json.result?.isError
    ? { status: 200, error: content.split(":")[0] }
    : { status: 200, value: JSON.parse(content) };
}

const envelope = (result) => ({
  protocolVersion: 1,
  runId,
  status: "completed",
  result,
  usage: { gatewayCalls: 3 },
});

switch (input.mode) {
  case "report": {
    const companies = await call("crm.company.list", { limit: 10 });
    const proposed = await call("proposals.company.propose", {
      retryKey: "propose-1",
      input: { name: input.name },
    });
    // Guarded by customer:read, which the credential holds, but not declared.
    const outside = await call("workspace.company.list", { limit: 1 });
    const result = {
      companies: companies.value?.length ?? -1,
      proposedId: proposed.value?.id ?? null,
      outside: outside.error ?? "allowed",
      env: Object.keys(process.env).sort().join(","),
    };
    // Completing directly, rather than printing the result.
    const done = await call("remote-plugins.run.complete", {
      retryKey: "complete",
      input: envelope(result),
    });
    if (done.status !== 200 || done.error) process.exit(3);
    break;
  }
  case "stdout":
    process.stdout.write(JSON.stringify(envelope({ echoed: input.name })));
    break;
  case "invalid":
    process.stdout.write(JSON.stringify(envelope({ echoed: 42 })));
    break;
  case "big":
    process.stdout.write(JSON.stringify(envelope({ echoed: "x".repeat(400) })));
    break;
  case "fail":
    process.stdout.write(
      JSON.stringify({
        protocolVersion: 1,
        runId,
        status: "failed",
        error: { code: "UPSTREAM", message: "The plugin could not finish." },
      }),
    );
    break;
  case "exit":
    process.exit(1);
  case "sleep":
    await new Promise((resolve) => setTimeout(resolve, 60_000));
    break;
}
