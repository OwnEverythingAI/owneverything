// End-to-end acceptance proof for the v0.5 Hero Loop (docs/v1-operating-loop.md).
//
// Creates two uniquely named databases on a disposable PostgreSQL server, builds
// the production web app (unless OPERATING_LOOP_SKIP_BUILD=1), runs proof.ts
// against the unmodified production server with embedded workers enabled, and
// drops everything afterwards. Only external interfaces (local OpenAI-compatible
// LLM endpoint and local webhook receiver) are deterministic HTTP endpoints.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
const { NODE_TEST_CONTEXT: _, ...environment } = process.env;
const started = Date.now();
// Outside the checkout: `pnpm backup export` refuses a directory inside it.
const work = mkdtempSync(join(tmpdir(), "operating-loop-proof-"));
const runTmpDir = join(work, "tmp");
mkdirSync(runTmpDir, { recursive: true });
const [source, restored] = ["source", "restored"].map(
  (kind) => `loop_${kind}_test_${randomUUID().replaceAll("-", "")}`,
);
const url = (database) => {
  const next = new URL(base);
  next.pathname = `/${database}`;
  return next.href;
};
// Fresh fictional secrets per run, so any leak is attributable to this run.
const secrets = {
  LOOP_AUTH_SECRET: randomBytes(32).toString("hex"),
  LOOP_AGENT_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  LOOP_INBOX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  LOOP_WEBHOOK_SECRET: randomBytes(24).toString("hex"),
  LOOP_LLM_API_KEY: `sk-loop-${randomBytes(16).toString("hex")}`,
};
function admin(statement) {
  execFileSync("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", statement], {
    cwd: repository,
    stdio: "inherit",
    env: {
      ...environment,
      TMPDIR: runTmpDir,
      OWNEVERYTHING_PROOF_DIRECTORY: work,
      PGDATABASE: decodeURIComponent(base.pathname.slice(1)),
      PGHOST: base.hostname,
      PGPORT: base.port || "5432",
      PGUSER: decodeURIComponent(base.username),
      PGPASSWORD: decodeURIComponent(base.password),
    },
  });
}

let output = "";
let code = 1;
try {
  admin(`CREATE DATABASE "${source}"`);
  admin(`CREATE DATABASE "${restored}"`);
  if (environment.OPERATING_LOOP_SKIP_BUILD === "1")
    console.log("Using the existing production build (OPERATING_LOOP_SKIP_BUILD=1)");
  else
    execFileSync("pnpm", ["build"], {
      cwd: repository,
      stdio: ["ignore", "ignore", "inherit"],
      env: { ...environment, TMPDIR: runTmpDir },
    });
  const child = spawn(
    "pnpm",
    [
      "--silent",
      "--filter",
      "@owneverything/web",
      "exec",
      "node",
      "--import",
      "tsx",
      "../../tests/operating-loop/proof.ts",
    ],
    {
      cwd: repository,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...environment,
        ...secrets,
        TMPDIR: runTmpDir,
        DATABASE_URL: url(source),
        LOOP_SOURCE_DATABASE_URL: url(source),
        LOOP_RESTORE_DATABASE_URL: url(restored),
        LOOP_REPOSITORY: repository,
        LOOP_WORK: work,
        OWNEVERYTHING_PROOF_DIRECTORY: work,
      },
    },
  );
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      output += chunk;
      (stream === child.stdout ? process.stdout : process.stderr).write(chunk);
    });
  code = await new Promise((r) => child.once("close", r));
  // Independent of proof.ts: no credential-shaped value or run secret in any line.
  const leaks = [
    ...output.matchAll(
      /oe_(?:agent|run)_[A-Za-z0-9_-]{20,}|whsec_[A-Za-z0-9_-]{16,}|sk-loop-[A-Za-z0-9_-]{12,}/g,
    ),
  ].map((m) => m[0].slice(0, 12));
  for (const [name, value] of Object.entries(secrets)) {
    if (output.includes(value)) leaks.push(name);
  }
  if (leaks.length) {
    console.error(`FAIL: credential material in captured output (${leaks.join(", ")}…)`);
    code = 1;
  }
} finally {
  admin(`DROP DATABASE IF EXISTS "${source}" WITH (FORCE)`);
  admin(`DROP DATABASE IF EXISTS "${restored}" WITH (FORCE)`);
  if (environment.KEEP_OPERATING_LOOP_PROOF === "1")
    console.log(`Proof retained at ${work}; its archive contains credential hashes and fictional data`);
  else rmSync(work, { recursive: true, force: true });
}
const seconds = ((Date.now() - started) / 1000).toFixed(1);
if (code === 0) console.log(`PASS: v0.5 Hero Loop acceptance proof in ${seconds} s`);
else {
  console.error(`FAIL: v0.5 Hero Loop acceptance proof (${seconds} s)`);
  process.exitCode = 1;
}
