// Checks what an AI client receives from the MCP server against budgets
// (ADR 0076): the tool list, the instructions, the prompts, and what every
// read returns by default.
//
// Creates a uniquely named database on a disposable PostgreSQL server, seeds
// the fictional populated preview workspace into it, runs
// apps/web/scripts/mcp-surface.ts in process, and drops the database. No web
// server is started, no model is called, and nothing leaves the machine.
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
if (!process.env.DATABASE_URL)
  throw new Error(
    "Set DATABASE_URL to a disposable PostgreSQL server with CREATE DATABASE access",
  );
const base = new URL(process.env.DATABASE_URL);
if (!/test|disposable/i.test(decodeURIComponent(base.pathname)))
  throw new Error("Use a disposable test database");
if (!["127.0.0.1", "localhost", "[::1]"].includes(base.hostname))
  throw new Error("The preview workspace is seeded on a local PostgreSQL server only");
const { NODE_TEST_CONTEXT: _, ...environment } = process.env;

// The seeder accepts only a fresh local database whose name ends in _preview.
const database = `surface_${randomUUID().replaceAll("-", "")}_preview`;
const url = new URL(base);
url.pathname = `/${database}`;
url.search = "";
const preview = {
  ...environment,
  DATABASE_URL: url.href,
  OWNEVERYTHING_AUTH_MODE: "local",
  OWNEVERYTHING_PUBLIC_URL: "http://127.0.0.1:4174",
  OWNEVERYTHING_ORGANIZATION_ID: "surface-preview",
  // Fresh per run and never used to sign in: the check connects in process.
  OWNEVERYTHING_PREVIEW_PASSWORD: randomBytes(12).toString("hex"),
  OWNEVERYTHING_AUTH_SECRET: randomBytes(32).toString("hex"),
  OWNEVERYTHING_EMBEDDED_WORKER: "0",
};

function admin(statement) {
  execFileSync("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", statement], {
    cwd: repository,
    stdio: "inherit",
    env: {
      ...environment,
      PGDATABASE: decodeURIComponent(base.pathname.slice(1)),
      PGHOST: base.hostname,
      PGPORT: base.port || "5432",
      PGUSER: decodeURIComponent(base.username),
      PGPASSWORD: decodeURIComponent(base.password),
    },
  });
}
const web = (args, stdio) =>
  execFileSync("pnpm", ["--silent", "--filter", "@owneverything/web", "exec", ...args], {
    cwd: repository,
    stdio,
    env: preview,
  });

let code = 1;
try {
  admin(`CREATE DATABASE "${database}"`);
  console.log("Seeding the fictional preview workspace…");
  web(["tsx", "scripts/seed-preview.ts"], ["ignore", "ignore", "inherit"]);
  web(
    ["node", "--import", "tsx", "--import", "@owneverything/testing/css", "scripts/mcp-surface.ts"],
    "inherit",
  );
  code = 0;
} catch (cause) {
  // The check prints its own findings; anything else is a harness failure.
  if (!(cause && typeof cause === "object" && "status" in cause))
    console.error(cause instanceof Error ? cause.message : cause);
} finally {
  try {
    admin(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  } catch {
    console.error(`Could not drop ${database}; remove it by hand`);
  }
}
process.exit(code);
