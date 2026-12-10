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
  /** Every tool definition together. A client without tool search loads all of it. */
  toolList: 285_000,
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
  const server = createMcpServer(platform, principal, {
    audit: () => {},
    enabledApps: await listEnabledAppIds(platform.db, organizationId),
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
    `the tool list is ${thousands(listSize)} characters (budget ${thousands(BUDGET.toolList)})`,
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

  // Every read a client can make without knowing anything yet.
  const results: { name: string; chars: number; presented: boolean }[] = [];
  let needArguments = 0;
  for (const tool of tools) {
    if (!tool.annotations?.readOnlyHint) continue;
    if ((tool.inputSchema.required ?? []).length) {
      needArguments += 1;
      continue;
    }
    const result = await client.callTool({ name: tool.name, arguments: {} });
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
      `Tools: ${tools.length}, ${thousands(listSize)} characters (budget ${thousands(BUDGET.toolList)})`,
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
