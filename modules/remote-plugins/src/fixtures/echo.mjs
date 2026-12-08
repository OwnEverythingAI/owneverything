// Test fixture: echoes its invocation as a result on stdout, or sleeps.
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const invocation = JSON.parse(raw);
if (invocation.input.sleep) await new Promise((r) => setTimeout(r, 60_000));
process.stdout.write("diagnostic line\n");
process.stdout.write(
  JSON.stringify({
    protocolVersion: 1,
    runId: invocation.runId,
    status: "completed",
    result: {
      command: invocation.command,
      input: invocation.input,
      hasCredential: invocation.credential.startsWith("oe_run_"),
      env: Object.keys(process.env).filter((k) => !k.startsWith("__CF")),
    },
  }),
);
