import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  getBundledIntegrationPack,
  type OpenIntegrationPackV2,
} from "@owneverything/contracts";
import {
  buildCompanionEnv,
  formatCompanionHeader,
  listDeployablePacks,
  mergeAllowedPrivateHostsEnv,
  parseCompanionHeader,
  parseDotEnv,
  parseStackCliArgs,
  removeAllowedPrivateHostsEnv,
  renderCompanionComposeYaml,
  stackAdd,
  stackRemove,
  validateDeployBlueprint,
  type CommandRunOptions,
} from "./stack.ts";

async function createTempDeployDir(): Promise<{
  dir: string;
  composeContent: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), "oe-stack-test-"));
  const composeContent = [
    "services:",
    "  postgres:",
    "    image: postgres:17",
    "  app:",
    "    image: owneverything:local",
    "",
  ].join("\n");
  await writeFile(join(dir, "docker-compose.yml"), composeContent, "utf8");
  return { dir, composeContent };
}

test("listDeployablePacks returns all 4 Class A packs and tracks overlay install state", async () => {
  const { dir } = await createTempDeployDir();
  try {
    const initial = listDeployablePacks({ deployDir: dir });
    assert.deepEqual(
      initial.map((e) => e.slug),
      ["documenso", "formbricks", "listmonk", "umami"],
    );
    for (const entry of initial) {
      assert.equal(entry.installed, false);
      assert.match(entry.digestPrefix, /^sha256:[a-f0-9]{12}$/);
    }

    await stackAdd("umami", { deployDir: dir, skipUp: true, skipInstall: true });
    const afterAdd = listDeployablePacks({ deployDir: dir });
    const umami = afterAdd.find((e) => e.slug === "umami");
    const listmonk = afterAdd.find((e) => e.slug === "listmonk");
    assert.equal(umami?.installed, true);
    assert.equal(listmonk?.installed, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("renderCompanionComposeYaml emits exact first-line metadata header and keeps secrets out of YAML", () => {
  const listmonk = getBundledIntegrationPack("listmonk")!;
  const yaml = renderCompanionComposeYaml(listmonk);
  const firstLine = yaml.split("\n")[0];
  assert.equal(
    firstLine,
    "# owneverything-companion: app=listmonk database=listmonk role=listmonk port=9000",
  );
  assert.equal(
    firstLine,
    formatCompanionHeader("listmonk", listmonk.deploy!),
  );

  const parsedMeta = parseCompanionHeader(yaml);
  assert.deepEqual(parsedMeta, {
    app: "listmonk",
    database: "listmonk",
    role: "listmonk",
    port: 9000,
  });

  assert.match(yaml, /image: listmonk\/listmonk:v4\.1\.0@sha256:[a-f0-9]{64}/);
  assert.match(yaml, /- \.\/compose\.apps\/listmonk\.env/);
  assert.match(yaml, /127\.0\.0\.1:\$\{OWNEVERYTHING_LISTMONK_PORT:-9000\}:9000/);
  assert.doesNotMatch(yaml, /COMPANION_DB_PASSWORD/);
  assert.doesNotMatch(yaml, /LISTMONK_DB__PASSWORD/);
});

test("validateDeployBlueprint enforces SPDX allowlist, digest pinning, and Class A deploy presence", () => {
  const posthog = getBundledIntegrationPack("posthog")!;
  assert.throws(
    () => validateDeployBlueprint(posthog),
    /does not declare a Class A deploy blueprint/,
  );

  const valid = getBundledIntegrationPack("umami")!;
  assert.equal(validateDeployBlueprint(valid).licenseSpdx, "MIT");

  const disallowedLicensePack = {
    id: "custom-app",
    deploy: {
      ...valid.deploy!,
      licenseSpdx: "BSL-1.1",
    },
  } as unknown as OpenIntegrationPackV2;
  assert.throws(
    () => validateDeployBlueprint(disallowedLicensePack),
    /disallowed SPDX license "BSL-1\.1"/,
  );

  const unpinnedTagPack = {
    id: "custom-app",
    deploy: {
      ...valid.deploy!,
      image: "ghcr.io/umami-software/umami:postgresql-latest",
    },
  } as unknown as OpenIntegrationPackV2;
  assert.throws(
    () => validateDeployBlueprint(unpinnedTagPack),
    /pin its container image by sha256 digest/,
  );

  const shortDigestPack = {
    id: "custom-app",
    deploy: {
      ...valid.deploy!,
      image: "ghcr.io/umami-software/umami@sha256:deadbeef",
    },
  } as unknown as OpenIntegrationPackV2;
  assert.throws(
    () => validateDeployBlueprint(shortDigestPack),
    /pin its container image by sha256 digest/,
  );
});

test("mergeAllowedPrivateHostsEnv and removeAllowedPrivateHostsEnv are idempotent and preserve existing settings", () => {
  // Empty file
  const first = mergeAllowedPrivateHostsEnv("", "listmonk:9000");
  assert.equal(first, "OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS=listmonk:9000\n");

  // Re-adding same entry is a no-op
  const duplicate = mergeAllowedPrivateHostsEnv(first, "listmonk:9000");
  assert.equal(duplicate, first);

  // Adding a second host alongside other settings and comments
  const existing = [
    "# OwnEverything config",
    "OWNEVERYTHING_AUTH_MODE=local",
    "OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS=listmonk:9000,custom:8080",
    "OWNEVERYTHING_PUBLIC_URL=http://localhost:3000",
    "",
  ].join("\n");
  const merged = mergeAllowedPrivateHostsEnv(existing, "umami:3000");
  assert.equal(
    merged,
    [
      "# OwnEverything config",
      "OWNEVERYTHING_AUTH_MODE=local",
      "OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS=listmonk:9000,custom:8080,umami:3000",
      "OWNEVERYTHING_PUBLIC_URL=http://localhost:3000",
      "",
    ].join("\n"),
  );

  // Removing middle entry preserves others
  const removedOne = removeAllowedPrivateHostsEnv(merged, "custom:8080");
  assert.equal(
    removedOne,
    [
      "# OwnEverything config",
      "OWNEVERYTHING_AUTH_MODE=local",
      "OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS=listmonk:9000,umami:3000",
      "OWNEVERYTHING_PUBLIC_URL=http://localhost:3000",
      "",
    ].join("\n"),
  );

  // Removing remaining entries removes the line cleanly while preserving other lines
  const removedTwo = removeAllowedPrivateHostsEnv(removedOne, "listmonk:9000");
  const removedAll = removeAllowedPrivateHostsEnv(removedTwo, "umami:3000");
  assert.equal(
    removedAll,
    [
      "# OwnEverything config",
      "OWNEVERYTHING_AUTH_MODE=local",
      "OWNEVERYTHING_PUBLIC_URL=http://localhost:3000",
      "",
    ].join("\n"),
  );
});

test("stackAdd --dry-run writes zero files and does not touch docker-compose.yml", async () => {
  const { dir, composeContent } = await createTempDeployDir();
  try {
    let commandInvoked = false;
    const result = await stackAdd("listmonk", {
      deployDir: dir,
      dryRun: true,
      runCommand: async () => {
        commandInvoked = true;
        return { stdout: "", stderr: "" };
      },
    });
    assert.equal(result.dryRun, true);
    assert.equal(result.started, false);
    assert.equal(commandInvoked, false);
    assert.equal(existsSync(join(dir, "compose.apps")), false);
    assert.equal(existsSync(join(dir, ".env")), false);
    assert.equal(
      await readFile(join(dir, "docker-compose.yml"), "utf8"),
      composeContent,
    );
    assert.match(
      result.composeYaml,
      /^# owneverything-companion: app=listmonk database=listmonk role=listmonk port=9000\n/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("stackAdd --skip-up generates overlay, 0600 secrets, preserves secrets on re-run, and never mutates docker-compose.yml", async () => {
  const { dir, composeContent } = await createTempDeployDir();
  try {
    await writeFile(
      join(dir, ".env"),
      "OWNEVERYTHING_AUTH_MODE=local\n",
      "utf8",
    );

    const first = await stackAdd("listmonk", {
      deployDir: dir,
      skipUp: true,
      skipInstall: true,
    });
    assert.equal(first.dryRun, false);
    assert.equal(first.started, false);
    assert.equal(first.allowedPrivateHost, "listmonk:9000");
    assert.equal(first.baseUrl, "http://listmonk:9000");

    // docker-compose.yml must be untouched byte-for-byte
    assert.equal(
      await readFile(join(dir, "docker-compose.yml"), "utf8"),
      composeContent,
    );

    // Overlay file has exact first-line header
    const overlay = await readFile(first.overlayPath, "utf8");
    assert.equal(
      overlay.split("\n")[0],
      "# owneverything-companion: app=listmonk database=listmonk role=listmonk port=9000",
    );

    // Companion .env has mode 0600 and resolved secrets
    const envStat = await stat(first.envPath);
    assert.equal(envStat.mode & 0o777, 0o600);
    const envRaw1 = await readFile(first.envPath, "utf8");
    const env1 = parseDotEnv(envRaw1);
    assert.equal(env1["LISTMONK_DB__DATABASE"], "listmonk");
    assert.equal(env1["LISTMONK_DB__USER"], "listmonk");
    assert.equal(env1["LISTMONK_DB__HOST"], "postgres");
    assert.equal(env1["LISTMONK_DB__PASSWORD"], env1["COMPANION_DB_PASSWORD"]);
    assert.match(env1["COMPANION_DB_PASSWORD"]!, /^[a-f0-9]{48}$/);

    // deploy/.env updated idempotently
    const deployEnv1 = await readFile(join(dir, ".env"), "utf8");
    assert.equal(
      deployEnv1,
      "OWNEVERYTHING_AUTH_MODE=local\nOWNEVERYTHING_ALLOWED_PRIVATE_HOSTS=listmonk:9000\n",
    );

    // Re-running stackAdd preserves existing secrets and does not duplicate allowlist
    await stackAdd("listmonk", {
      deployDir: dir,
      skipUp: true,
      skipInstall: true,
    });
    const env2 = parseDotEnv(await readFile(first.envPath, "utf8"));
    assert.equal(env2["COMPANION_DB_PASSWORD"], env1["COMPANION_DB_PASSWORD"]);
    assert.equal(env2["COMPANION_APP_SECRET"], env1["COMPANION_APP_SECRET"]);
    assert.equal(await readFile(join(dir, ".env"), "utf8"), deployEnv1);

    // stackRemove without --purge-db removes overlay + allowlist but keeps .env
    const removed = await stackRemove("listmonk", {
      deployDir: dir,
      skipDown: true,
    });
    assert.equal(removed.removedOverlay, true);
    assert.equal(removed.removedEnv, false);
    assert.equal(removed.purgedDb, false);
    assert.equal(existsSync(first.overlayPath), false);
    assert.equal(existsSync(first.envPath), true);
    assert.equal(
      await readFile(join(dir, ".env"), "utf8"),
      "OWNEVERYTHING_AUTH_MODE=local\n",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildCompanionEnv maps URL envVars to postgres:// URLs and non-URL envVars to DB name", () => {
  const umami = getBundledIntegrationPack("umami")!;
  const umamiEnv = buildCompanionEnv(umami);
  assert.match(
    umamiEnv.envMap["DATABASE_URL"]!,
    /^postgres:\/\/umami:[a-f0-9]{48}@postgres:5432\/umami$/,
  );
  assert.equal(
    umamiEnv.envMap["APP_SECRET"],
    umamiEnv.secrets.COMPANION_APP_SECRET,
  );

  const documenso = getBundledIntegrationPack("documenso")!;
  const docEnv = buildCompanionEnv(documenso);
  assert.match(
    docEnv.envMap["NEXT_PRIVATE_DATABASE_URL"]!,
    /^postgres:\/\/documenso:[a-f0-9]{48}@postgres:5432\/documenso$/,
  );
  assert.equal(
    docEnv.envMap["NEXT_PRIVATE_DIRECT_DATABASE_URL"],
    docEnv.envMap["NEXT_PRIVATE_DATABASE_URL"],
  );
});

test("stackAdd orchestrates postgres provisioning, bootstrap command, compose up, health polling, and stackRemove --purge-db", async () => {
  const { dir } = await createTempDeployDir();
  try {
    const calls: Array<{
      command: string;
      args: readonly string[];
      stdin: string | undefined;
    }> = [];
    const runner = async (
      command: string,
      args: readonly string[],
      options?: CommandRunOptions,
    ) => {
      calls.push({ command, args, stdin: options?.stdin });
      return { stdout: "", stderr: "" };
    };

    let healthAttempts = 0;
    const mockFetch = (async (input: string | URL | Request) => {
      assert.equal(String(input), "http://127.0.0.1:19000/health");
      healthAttempts++;
      return new Response(healthAttempts >= 2 ? '{"data":true}' : "starting", {
        status: healthAttempts >= 2 ? 200 : 503,
      });
    }) as typeof fetch;

    const addResult = await stackAdd("listmonk", {
      deployDir: dir,
      composeProject: "oe-unit-test",
      pgPort: 55499,
      hostPort: 19000,
      skipInstall: true,
      runCommand: runner,
      fetchFn: mockFetch,
      sleepFn: async () => {},
    });

    assert.equal(addResult.started, true);
    assert.equal(healthAttempts, 2);
    assert.equal(calls.length, 4);

    // 1. postgres up --wait
    assert.deepEqual(calls[0]!.args.slice(-4), [
      "up",
      "-d",
      "--wait",
      "postgres",
    ]);
    assert.ok(calls[0]!.args.includes("oe-unit-test"));

    // 2. idempotent role + database SQL via stdin (never on CLI args)
    assert.ok(calls[1]!.args.includes("psql"));
    assert.match(calls[1]!.stdin ?? "", /CREATE ROLE "listmonk" LOGIN PASSWORD/);
    assert.match(calls[1]!.stdin ?? "", /CREATE DATABASE "listmonk" OWNER "listmonk"/);

    // 3. listmonk bootstrap command
    assert.deepEqual(calls[2]!.args.slice(-7), [
      "run",
      "--rm",
      "--no-deps",
      "listmonk",
      "./listmonk",
      "--install",
      "--idempotent",
      "--yes",
    ].slice(-7));
    assert.ok(calls[2]!.args.includes("--install"));
    assert.ok(calls[2]!.args.includes("--idempotent"));
    assert.ok(calls[2]!.args.includes("--yes"));

    // 4. up -d listmonk
    assert.deepEqual(calls[3]!.args.slice(-3), ["up", "-d", "listmonk"]);

    // Now test stackRemove --purge-db
    calls.length = 0;
    const removeResult = await stackRemove("listmonk", {
      deployDir: dir,
      composeProject: "oe-unit-test",
      purgeDb: true,
      runCommand: runner,
    });
    assert.equal(removeResult.removedOverlay, true);
    assert.equal(removeResult.removedEnv, true);
    assert.equal(removeResult.purgedDb, true);
    assert.equal(existsSync(addResult.overlayPath), false);
    assert.equal(existsSync(addResult.envPath), false);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0]!.args.slice(-4), ["rm", "-s", "-f", "listmonk"]);
    assert.match(calls[1]!.stdin ?? "", /DROP DATABASE IF EXISTS "listmonk"/);
    assert.match(calls[1]!.stdin ?? "", /DROP ROLE IF EXISTS "listmonk"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseStackCliArgs parses flags and rejects invalid ports or unknown flags", () => {
  const parsed = parseStackCliArgs([
    "add",
    "listmonk",
    "--dry-run",
    "--deploy-dir",
    "/tmp/deploy",
    "--compose-project",
    "my-proj",
    "--pg-port",
    "55479",
    "--host-port",
    "19000",
    "--skip-up",
    "--skip-install",
  ]);
  assert.equal(parsed.command, "add");
  assert.equal(parsed.app, "listmonk");
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.deployDir, "/tmp/deploy");
  assert.equal(parsed.composeProject, "my-proj");
  assert.equal(parsed.pgPort, 55479);
  assert.equal(parsed.hostPort, 19000);
  assert.equal(parsed.skipUp, true);
  assert.equal(parsed.skipInstall, true);

  assert.throws(() => parseStackCliArgs(["add", "listmonk", "--pg-port", "abc"]));
  assert.throws(() => parseStackCliArgs(["add", "listmonk", "--bogus"]));
});
