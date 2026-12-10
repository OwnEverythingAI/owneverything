// What an AI client receives from the MCP server, checked against budgets
// (ADR 0076). Run by `pnpm test:mcp-surface` against the populated preview
// workspace (`pnpm preview:seed`), as its owner through a Personal AI
// Connection. No model is called and nothing is written.
//
// A budget is a ratchet, not a target: lower one when the surface shrinks, and
// raise one only with the reason in the same change.
import { eq } from "drizzle-orm";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { listEnabledAppIds, type Principal } from "@owneverything/core";
import { user } from "@owneverything/core/auth";
import { createMcpServer } from "@owneverything/mcp";
import { createPlatform } from "../src/server/platform.ts";
import { rolePermissions } from "../src/server/workspace.ts";

/** Budgets in characters; a token is roughly four. */
const BUDGET = {
  /** Hybrid tools/list delivered by default to a Personal AI Connection (ADR 0077). */
  toolList: 40_000,
  /** Full flat catalog budget when a client requests `?tools=all`. */
  fullToolList: 320_000,
  /** One client cuts instructions at 4,096 characters; ours say the important things first. */
  instructions: 2_500,
  /** What a read tool returns when called with no arguments. */
  defaultResult: 25_000,
  /** The same for a tool presented for a model: a page of concise rows. */
  presentedResult: 10_000,
  /** A prompt says where to start; what a tool takes belongs in the tool. */
  prompt: 600,
} as const;

const databaseUrl = process.env["DATABASE_URL"];
const organizationId = process.env["OWNEVERYTHING_ORGANIZATION_ID"];
if (!databaseUrl || !organizationId)
  throw new Error("Set DATABASE_URL and OWNEVERYTHING_ORGANIZATION_ID to the seeded preview");

const platform = createPlatform(databaseUrl);
const failures: string[] = [];
const check = (ok: boolean, message: string) => {
  if (!ok) failures.push(message);
};
const size = (value: unknown) => JSON.stringify(value).length;
const thousands = (n: number) => n.toLocaleString("en-US");

try {
  const [owner] = await platform.db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.email, "owner@preview.example.test"));
  if (!owner) throw new Error("No preview owner: run `pnpm preview:seed` on this database first");
  const principal: Principal = {
    organizationId,
    actor: {
      kind: "user",
      id: owner.id,
      personalAi: { tokenId: "surface-check", name: "Surface check", authMethod: "token" },
    },
    permissions: rolePermissions.owner,
  };
  const enabledApps = await listEnabledAppIds(platform.db, organizationId);
  const server = createMcpServer(platform, principal, {
    audit: () => {},
    enabledApps,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "mcp-surface", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const instructions = client.getInstructions() ?? "";
  check(
    instructions.length <= BUDGET.instructions,
    `instructions are ${thousands(instructions.length)} characters (budget ${thousands(BUDGET.instructions)})`,
  );

  const { tools } = await client.listTools();
  const listSize = size(tools);
  check(
    listSize <= BUDGET.toolList,
    `the default Hybrid tool list is ${thousands(listSize)} characters (budget ${thousands(BUDGET.toolList)})`,
  );

  // Also check the full flat catalog (`toolDisclosure: "all"`) so every
  // callable read action stays under the default-result budget.
  const fullServer = createMcpServer(platform, principal, {
    audit: () => {},
    enabledApps,
    toolDisclosure: "all",
  });
  const [fullClientTransport, fullServerTransport] =
    InMemoryTransport.createLinkedPair();
  const fullClient = new Client({ name: "mcp-surface-all", version: "0.0.0" });
  await fullServer.connect(fullServerTransport);
  await fullClient.connect(fullClientTransport);
  const { tools: allTools } = await fullClient.listTools();
  const fullListSize = size(allTools);
  check(
    fullListSize <= BUDGET.fullToolList,
    `the full tool catalog is ${thousands(fullListSize)} characters (budget ${thousands(BUDGET.fullToolList)})`,
  );

  const { prompts } = await client.listPrompts();
  for (const prompt of prompts) {
    const got = await client.getPrompt({ name: prompt.name });
    const text = got.messages.map((m) => (m.content.type === "text" ? m.content.text : "")).join("");
    check(
      text.length <= BUDGET.prompt,
      `prompt ${prompt.name} is ${thousands(text.length)} characters (budget ${thousands(BUDGET.prompt)})`,
    );
  }

  // Every read a client can make without knowing anything yet (including
  // actions_search on the Hybrid surface and every underlying read action).
  const results: { name: string; chars: number; presented: boolean }[] = [];
  let needArguments = 0;
  const searchCheck = await client.callTool({ name: "actions_search", arguments: {} });
  if (!searchCheck.isError) {
    const searchText = (searchCheck.content as { type: string; text?: string }[])
      .map((part) => part.text ?? "")
      .join("");
    results.push({ name: "actions_search", chars: searchText.length, presented: true });
    check(
      searchText.length <= BUDGET.presentedResult,
      `actions_search returns ${thousands(searchText.length)} characters by default (budget ${thousands(BUDGET.presentedResult)})`,
    );
  }
  for (const tool of allTools) {
    if (!tool.annotations?.readOnlyHint) continue;
    if ((tool.inputSchema.required ?? []).length) {
      needArguments += 1;
      continue;
    }
    const result = await fullClient.callTool({ name: tool.name, arguments: {} });
    // Some reads need more than the schema can say, such as one of two fields.
    if (result.isError) {
      needArguments += 1;
      continue;
    }
    const text = (result.content as { type: string; text?: string }[])
      .map((part) => part.text ?? "")
      .join("");
    const presented = Boolean(
      (tool.inputSchema.properties as Record<string, unknown> | undefined)?.["detail"],
    );
    results.push({ name: tool.name, chars: text.length, presented });
    const budget = presented ? BUDGET.presentedResult : BUDGET.defaultResult;
    check(
      text.length <= budget,
      `${tool.name} returns ${thousands(text.length)} characters by default (budget ${thousands(budget)})`,
    );
    if (presented)
      check(
        result.structuredContent !== undefined && tool.outputSchema !== undefined,
        `${tool.name} is presented but does not declare and return a structured result`,
      );
  }
  results.sort((a, b) => b.chars - a.chars);

  console.log(
    [
      `Hybrid tools: ${tools.length}, ${thousands(listSize)} characters (budget ${thousands(BUDGET.toolList)})`,
      `Full catalog: ${allTools.length}, ${thousands(fullListSize)} characters (budget ${thousands(BUDGET.fullToolList)})`,
      `Instructions: ${thousands(instructions.length)} characters (budget ${thousands(BUDGET.instructions)})`,
      `Prompts: ${prompts.length}`,
      `Reads called with no arguments: ${results.length} (${needArguments} need arguments)`,
      "Largest default results:",
      ...results
        .slice(0, 8)
        .map((r) => `  ${thousands(r.chars).padStart(7)}  ${r.name}${r.presented ? "  (presented)" : ""}`),
      "Presented tools:",
      ...results
        .filter((r) => r.presented)
        .map((r) => `  ${thousands(r.chars).padStart(7)}  ${r.name}`),
    ].join("\n"),
  );
  await fullClient.close();
  await fullServer.close();
  await client.close();
  await server.close();
} finally {
  await platform.close();
}

if (failures.length) {
  console.error(`\nFAIL: ${failures.length} over budget\n${failures.map((f) => `  - ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("\nPASS: the MCP surface is within budget");
