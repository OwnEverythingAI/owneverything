import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  coreMigrationsFolder,
  resolveMigrationsFolder,
  withMigrationsDir,
} from "./index.ts";

test("resolveMigrationsFolder uses fallback when OWNEVERYTHING_MIGRATIONS_DIR is unset or blank", () => {
  const previous = process.env["OWNEVERYTHING_MIGRATIONS_DIR"];
  try {
    delete process.env["OWNEVERYTHING_MIGRATIONS_DIR"];
    assert.equal(
      resolveMigrationsFolder("core", coreMigrationsFolder),
      coreMigrationsFolder,
    );

    process.env["OWNEVERYTHING_MIGRATIONS_DIR"] = "   ";
    assert.equal(
      resolveMigrationsFolder("crm", "/repo/modules/crm/drizzle"),
      "/repo/modules/crm/drizzle",
    );
  } finally {
    if (previous === undefined) delete process.env["OWNEVERYTHING_MIGRATIONS_DIR"];
    else process.env["OWNEVERYTHING_MIGRATIONS_DIR"] = previous;
  }
});

test("resolveMigrationsFolder resolves owner subdirectory when OWNEVERYTHING_MIGRATIONS_DIR is set", () => {
  const previous = process.env["OWNEVERYTHING_MIGRATIONS_DIR"];
  try {
    process.env["OWNEVERYTHING_MIGRATIONS_DIR"] = "/app/migrations";
    assert.equal(
      resolveMigrationsFolder("core", coreMigrationsFolder),
      join("/app/migrations", "core"),
    );
    assert.equal(
      resolveMigrationsFolder("remote-plugins", "/repo/modules/remote-plugins/drizzle"),
      join("/app/migrations", "remote-plugins"),
    );
    assert.throws(
      () => resolveMigrationsFolder("../etc", "/fallback"),
      /Invalid migration owner/,
    );
  } finally {
    if (previous === undefined) delete process.env["OWNEVERYTHING_MIGRATIONS_DIR"];
    else process.env["OWNEVERYTHING_MIGRATIONS_DIR"] = previous;
  }
});

test("withMigrationsDir scopes override across sync and async work without mutating process.env", async () => {
  const previous = process.env["OWNEVERYTHING_MIGRATIONS_DIR"];
  try {
    process.env["OWNEVERYTHING_MIGRATIONS_DIR"] = "/env/migrations";

    const syncResult = withMigrationsDir(" /scoped/migrations ", () =>
      resolveMigrationsFolder("core", coreMigrationsFolder),
    );
    assert.equal(syncResult, join("/scoped/migrations", "core"));
    assert.equal(process.env["OWNEVERYTHING_MIGRATIONS_DIR"], "/env/migrations");
    assert.equal(
      resolveMigrationsFolder("core", coreMigrationsFolder),
      join("/env/migrations", "core"),
    );

    const asyncResult = await withMigrationsDir("/async/migrations", async () => {
      await Promise.resolve();
      return resolveMigrationsFolder("crm", "/repo/modules/crm/drizzle");
    });
    assert.equal(asyncResult, join("/async/migrations", "crm"));
    assert.equal(
      resolveMigrationsFolder("crm", "/repo/modules/crm/drizzle"),
      join("/env/migrations", "crm"),
    );

    assert.equal(
      withMigrationsDir("   ", () =>
        resolveMigrationsFolder("crm", "/repo/modules/crm/drizzle"),
      ),
      join("/env/migrations", "crm"),
    );
    delete process.env["OWNEVERYTHING_MIGRATIONS_DIR"];
    assert.equal(
      withMigrationsDir(undefined, () =>
        resolveMigrationsFolder("crm", "/repo/modules/crm/drizzle"),
      ),
      "/repo/modules/crm/drizzle",
    );
  } finally {
    if (previous === undefined) delete process.env["OWNEVERYTHING_MIGRATIONS_DIR"];
    else process.env["OWNEVERYTHING_MIGRATIONS_DIR"] = previous;
  }
});
