import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packageInstallation } from "../../scripts/package-installation.mjs";
const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const baseline = "f16df59814915595d0ce1b6dbf5df8a966e08452";
// This template introduces plugin composition on the historical host. Pin it:
// today's template may require host exports that did not exist in the baseline.
const templateBaseline = "f16df59814915595d0ce1b6dbf5df8a966e08452";
const { NODE_TEST_CONTEXT: _, ...environment } = process.env;
if (
  !environment.DATABASE_URL ||
  !/test|disposable/.test(new URL(environment.DATABASE_URL).pathname)
)
  throw new Error(
    "DATABASE_URL must name a disposable test database with CREATE DATABASE access",
  );
// Deliberately outside the platform checkout: no ancestor workspace or symlink can rescue packaging errors.
const work = mkdtempSync(join(tmpdir(), "owneverything-packages-"));
const database = `packages_test_${randomUUID().replaceAll("-", "")}`;
const databaseUrl = new URL(environment.DATABASE_URL);
const adminUrl = new URL(databaseUrl);
databaseUrl.pathname = `/${database}`;
const proofEnv = {
  ...environment,
  CI: "true",
  DATABASE_URL: databaseUrl.href,
  PROOF_STATE: join(work, "state.json"),
};
function run(program, args, cwd = repository, env = proofEnv) {
  return execFileSync(program, args, { cwd, env, stdio: "inherit" });
}
function admin(sql) {
  run("psql", ["-X", "-v", "ON_ERROR_STOP=1", "-c", sql], repository, {
    ...environment,
    PGDATABASE: decodeURIComponent(adminUrl.pathname.slice(1)),
    PGHOST: adminUrl.hostname,
    PGPORT: adminUrl.port || "5432",
    PGUSER: decodeURIComponent(adminUrl.username),
    PGPASSWORD: decodeURIComponent(adminUrl.password),
  });
}
function hash(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
function prepare(source, target) {
  // The same installer manages historical and current platform packages. Actual checks run in each candidate.
  const driver = join(repository, ".tmp/package-driver.mts");
  mkdirSync(dirname(driver), { recursive: true });
  writeFileSync(
    driver,
    `import { preparePluginInstallation } from "../packages/host/src/cli/plugin-installer.ts";\nawait preparePluginInstallation(process.argv[2]!, process.argv[3]!);\n`,
  );
  let args;
  let cwd;
  if (JSON.parse(readFileSync(join(source, "package.json"))).scripts.plugins) {
    run(
      "pnpm",
      ["install", "--ignore-scripts", "--no-frozen-lockfile"],
      source,
    );
    args = ["exec", "node", "--import", "tsx", "scripts/plugins.ts", "prepare", target];
    cwd = source;
  } else {
    args = [
      "--filter",
      "@owneverything/host",
      "exec",
      "node",
      "--import",
      "tsx",
      driver,
      source,
      target,
    ];
    cwd = repository;
  }
  try {
    const output = execFileSync("pnpm", args, {
      cwd,
      env: proofEnv,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
    process.stdout.write(output);
  } catch (error) {
    process.stdout.write(error.stdout ?? "");
    throw error;
  }
}
async function smoke(app) {
  const server = spawn(process.execPath, [".output/server/index.mjs"], {
    cwd: app,
    env: { ...environment, DATABASE_URL: "", HOST: "127.0.0.1", PORT: "3197" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  server.stdout.on("data", (x) => (logs += x));
  server.stderr.on("data", (x) => (logs += x));
  try {
    let response;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (server.exitCode !== null) throw new Error(logs);
      try {
        response = await fetch("http://127.0.0.1:3197/customer-notes");
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    assert.ok(response?.ok, logs);
    assert.match(await response.text(), /Independent notes plugin/);
    const assets = join(app, ".output/public/assets");
    for (const file of readdirSync(assets).filter((x) => x.endsWith(".js")))
      assert.ok(
        !readFileSync(join(assets, file), "utf8").includes(
          "EXTERNAL_PLUGIN_SERVER_ONLY",
        ),
        "Server code leaked into browser assets",
      );
    console.log(
      "PASS: installed plugin page served by the production app with no server code in browser assets",
    );
  } finally {
    server.kill("SIGTERM");
    await new Promise((r) => server.once("close", r));
  }
}
try {
  admin(`CREATE DATABASE "${database}"`);
  const historical = join(work, "historical");
  mkdirSync(historical);
  run("git", [
    "archive",
    "--format=tar",
    `--output=${join(work, "baseline.tar")}`,
    baseline,
  ]);
  run("tar", ["-xf", join(work, "baseline.tar"), "-C", historical]);
  const template = join(work, "template");
  mkdirSync(template);
  run("git", [
    "archive", "--format=tar", `--output=${join(work, "template.tar")}`,
    templateBaseline, "templates/customer",
  ]);
  run("tar", ["-xf", join(work, "template.tar"), "-C", template]);
  const plugin = join(work, "plugin-source");
  cpSync(join(repository, "tests/plugin-packages/fixture"), plugin, {
    recursive: true,
  });
  run("pnpm", ["pack", "--pack-destination", work], plugin);
  const archive = join(work, "example-customer-notes-1.0.0.tgz");
  const checksum = hash(archive);
  const manifest = {
    formatVersion: 1,
    plugins: [
      {
        package: "@example/customer-notes",
        name: "customer-notes",
        version: "1.0.0",
        archive: "vendor/customer-notes.tgz",
        sha256: checksum,
        web: true,
        grants: {
          owner: ["customer-notes:read", "customer-notes:write"],
          viewer: ["customer-notes:read"],
        },
      },
    ],
  };
  // Remove the author's source before installation; only the package is available.
  rmSync(plugin, { recursive: true });
  const candidates = [];
  for (const [label, platform] of [
    ["before", historical],
    ["after", repository],
  ]) {
    const source = packageInstallation(
      join(work, `${label}-source`),
      platform,
      candidates[0] ?? join(template, "templates/customer"),
    );
    if (label === "before") {
      cpSync(archive, join(source, "vendor/customer-notes.tgz"));
      writeFileSync(
        join(source, "plugins.json"),
        JSON.stringify(manifest, null, 2),
      );
      writeFileSync(
        join(source, "customer-owned.txt"),
        "Retain my application source\n",
      );
      writeFileSync(
        join(source, ".gitignore"),
        readFileSync(join(source, ".gitignore"), "utf8") + "customer-local/\n",
      );
    }
    const sourcePackage = readFileSync(join(source, "package.json"));
    const candidate = join(work, label);
    prepare(source, candidate);
    assert.deepEqual(
      readFileSync(join(source, "package.json")),
      sourcePackage,
      "Preparing must not edit the source installation",
    );
    assert.equal(hash(join(candidate, "vendor/customer-notes.tgz")), checksum);
    assert.equal(
      readFileSync(join(candidate, "customer-owned.txt"), "utf8"),
      "Retain my application source\n",
    );
    assert.match(
      readFileSync(join(candidate, ".gitignore"), "utf8"),
      /customer-local\//,
    );
    cpSync(
      join(repository, "tests/plugin-packages/proof.ts"),
      join(candidate, "scripts/proof.ts"),
    );
    run("pnpm", ["exec", "node", "--import", "tsx", "scripts/proof.ts", label], candidate);
    await smoke(candidate);
    candidates.push(candidate);
  }
  assert.deepEqual(
    readFileSync(join(candidates[0], "plugins.json")),
    readFileSync(join(candidates[1], "plugins.json")),
  );
  assert.deepEqual(
    readFileSync(join(candidates[0], "src/composition/plugins.server.ts")),
    readFileSync(join(candidates[1], "src/composition/plugins.server.ts")),
  );
  // A supported package format with an incompatible plugin API must never produce a deployable candidate.
  const badSource = join(work, "bad-plugin");
  cpSync(join(repository, "tests/plugin-packages/fixture"), badSource, {
    recursive: true,
  });
  const path = join(badSource, "manifest.js");
  writeFileSync(
    path,
    readFileSync(path, "utf8").replace('"^0.5.0"', '"^99.0.0"'),
  );
  run("pnpm", ["pack", "--pack-destination", work], badSource);
  const invalid = join(work, "after-source");
  cpSync(archive, join(invalid, "vendor/customer-notes.tgz"));
  manifest.plugins[0].sha256 = hash(archive);
  writeFileSync(join(invalid, "plugins.json"), JSON.stringify(manifest));
  assert.throws(
    () => prepare(invalid, join(work, "rejected")),
    (error) => /requires API "\^99\.0\.0"/.test(String(error.stderr)),
  );
  assert.ok(!existsSync(join(work, "rejected")));
  assert.equal(
    hash(join(candidates[1], "vendor/customer-notes.tgz")),
    checksum,
  );
  const emptySource = packageInstallation(join(work, "empty-source"));
  prepare(emptySource, join(work, "empty-candidate"));
  console.log(
    "PASS: the default empty plugin manifest also produces a working build",
  );
  console.log(
    "PASS: independent package installed on 0.5.0 baseline, retained unchanged on current candidate, incompatible package rejected without touching either deployment",
  );
} finally {
  admin(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  if (process.env.KEEP_PLUGIN_PROOF === "1")
    console.log(`Proof retained at ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
