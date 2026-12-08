// A deterministic external MCP consumer for verifying scoped agent reads
// across the HTTP `/api/mcp` transport (e.g., after backup/restore).
import { mcpClient } from "./mcp-call.mjs";

const url = process.env["LOOP_AGENT_MCP_URL"];
const credential = process.env["LOOP_AGENT_CREDENTIAL"];
if (!url || !credential)
  throw new Error("Set LOOP_AGENT_MCP_URL and LOOP_AGENT_CREDENTIAL");

const client = mcpClient(url, credential);
const [mode, taskIdentifier, memoryEntryId] = process.argv.slice(2);

if (mode === "read") {
  if (!taskIdentifier || !memoryEntryId)
    throw new Error("Usage: agent.mjs read <taskIdentifier> <memoryEntryId>");
  const tools = await client.tools();
  const entry = await client.call("memory.entry.get", { id: memoryEntryId });
  const search = await client.call("memory.entry.search", {
    query: entry.title,
  });
  const task = await client.call("projects.task.resolve", {
    identifier: taskIdentifier,
  });
  console.log(
    JSON.stringify({
      toolsCount: tools.length,
      tools,
      entryId: entry.id,
      entryVersion: entry.version,
      entryTitle: entry.title,
      searchHits: search.rows.length,
      taskId: task?.id ?? null,
      taskIdentifier: task?.identifier ?? null,
      taskStatus: task?.status ?? null,
    }),
  );
} else {
  throw new Error("Usage: agent.mjs read <taskIdentifier> <memoryEntryId>");
}
