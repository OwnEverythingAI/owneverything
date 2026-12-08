import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
if (!process.env.DATABASE_URL)
  throw new Error("Set DATABASE_URL to a disposable PostgreSQL server with CREATE DATABASE access");
const base = new URL(process.env.DATABASE_URL);
if (!/test|disposable/i.test(decodeURIComponent(base.pathname)))
  throw new Error("Use a disposable test database");
const { NODE_TEST_CONTEXT: _, ...environment } = process.env;
const work = mkdtempSync(join(tmpdir(), "agent-management-proof-"));
const runTmpDir = join(work, "tmp");
mkdirSync(runTmpDir, { recursive: true });
const names = ["source", "restored"].map(
  (kind) => `agent_${kind}_test_${randomUUID().replaceAll("-", "")}`,
);
const proofEnvironment = {
  ...environment,
  TMPDIR: runTmpDir,
  OWNEVERYTHING_PROOF_DIRECTORY: work,
  AGENT_PROOF_DIRECTORY: work,
  AGENT_PROOF_SOURCE: repository,
  AGENT_PROOF_KEY: randomBytes(32).toString("base64"),
  AGENT_PROOF_SECRET: randomBytes(24).toString("hex"),
};
function admin(statement) {
  execFileSync("psql", ["-X", "-v", "ON_ERROR_STOP=1", "-c", statement], {
    cwd: repository,
    stdio: "inherit",
    env: {
      ...proofEnvironment,
      PGDATABASE: decodeURIComponent(base.pathname.slice(1)),
      PGHOST: base.hostname,
      PGPORT: base.port || "5432",
      PGUSER: decodeURIComponent(base.username),
      PGPASSWORD: decodeURIComponent(base.password),
    },
  });
}
function phase(command, database) {
  const url = new URL(base);
  url.pathname = `/${database}`;
  execFileSync("pnpm", ["--filter", "@owneverything/web", "exec", "node", "--import", "tsx",
    "../../tests/agent-management/proof.ts", command], {
    cwd: repository,
    stdio: "inherit",
    env: { ...proofEnvironment, DATABASE_URL: url.href },
  });
}
try {
  for (const name of names) admin(`CREATE DATABASE "${name}"`);
  phase("seed-export", names[0]);
  // A separate process opens the clean restored DB and starts a fresh worker.
  phase("restore-verify", names[1]);
  console.log("PASS: managed credentials, budgets, uncertain attempts, private grants, receipts, and approved artifacts survived the supported backup/restore CLI");
} finally {
  for (const name of names) admin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  if (process.env.KEEP_AGENT_MANAGEMENT_PROOF === "1")
    console.log(`Proof retained at ${work}; its database archive contains encrypted credentials and application data`);
  else rmSync(work, { recursive: true, force: true });
}
