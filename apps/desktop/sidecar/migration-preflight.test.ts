import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { migrationPreflightSql } from "./migration-preflight.ts";

const databaseUrl = process.env["DATABASE_URL"];
const skip = !databaseUrl ? "DATABASE_URL not set" : false;

// Exercise psql's actual variable quoting and the optional-table branches.
// All tables are isolated to this connection, including in staging tests.
function check(
  phase: "source" | "staging",
  fixture = "",
  email = "name.o'neil@example.test",
) {
  const url = new URL(databaseUrl!);
  const sql = migrationPreflightSql(phase, true).replaceAll(
    "public.",
    "pg_temp.",
  );
  return spawnSync(
    "psql",
    ["-X", "-qAt", "-w", "-v", "ON_ERROR_STOP=1", "-f", "-"],
    {
      encoding: "utf8",
      env: {
        PATH: process.env["PATH"],
        PGHOST: url.hostname,
        PGPORT: url.port || "5432",
        PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
        PGUSER: decodeURIComponent(url.username),
        PGPASSWORD: decodeURIComponent(url.password),
        OE_MIGRATION_OWNER: email,
      },
      input: `
      CREATE TEMP TABLE workspace_setup (organization_id text);
      CREATE TEMP TABLE memberships (organization_id text, user_id text, role text);
      CREATE TEMP TABLE auth_user (id text, email text, email_verified boolean, updated_at timestamptz);
      CREATE TEMP TABLE auth_account (user_id text, provider_id text);
      INSERT INTO workspace_setup VALUES ('local');
      INSERT INTO memberships VALUES ('local', 'member-1', 'owner');
      INSERT INTO auth_user VALUES ('member-1', 'local@owneverything.local', false, now());
      INSERT INTO auth_account VALUES ('member-1', 'credential');
      ${fixture}
      ${sql}
      SELECT id, email, email_verified, (SELECT count(*) FROM auth_account) FROM auth_user;
    `,
    },
  );
}

test(
  "preflight preserves the source and maps only the generated owner on staging",
  { skip },
  () => {
    const local = check("source");
    assert.equal(local.status, 0, local.stderr);
    assert.equal(
      local.stdout.trim(),
      "ready\nmember-1|local@owneverything.local|f|1",
    );
    const staged = check("staging");
    assert.equal(staged.status, 0, staged.stderr);
    assert.equal(
      staged.stdout.trim(),
      "ready\nmember-1|name.o'neil@example.test|t|0",
    );
    const matching = check(
      "staging",
      "UPDATE auth_user SET email = 'owner@example.test';",
      "owner@example.test",
    );
    assert.equal(matching.status, 0, matching.stderr);
    assert.equal(
      matching.stdout.trim(),
      "ready\nmember-1|owner@example.test|f|1",
    );
  },
);

test(
  "preflight rejects unsupported accounts and Studio data before upload",
  { skip },
  () => {
    for (const [fixture, reason] of [
      [
        "UPDATE auth_user SET email = 'other@example.test';",
        "OE_OWNER_MISMATCH",
      ],
      ["UPDATE memberships SET role = 'editor';", "OE_SETUP_INCOMPLETE"],
      [
        "INSERT INTO auth_user VALUES ('other', 'other@example.test');",
        "OE_SINGLE_OWNER_REQUIRED",
      ],
      [
        "INSERT INTO auth_account VALUES ('member-1', 'console');",
        "OE_SINGLE_OWNER_REQUIRED",
      ],
      [
        "CREATE TEMP TABLE studio_assets (status text); INSERT INTO studio_assets VALUES ('ready');",
        "OE_STUDIO_MEDIA",
      ],
      [
        "CREATE TEMP TABLE studio_publisher_connections (id text); INSERT INTO studio_publisher_connections VALUES ('provider');",
        "OE_STUDIO_PUBLISHER",
      ],
      [
        "CREATE TEMP TABLE studio_publication_attempts (checkpoint_encrypted text); INSERT INTO studio_publication_attempts VALUES ('pending');",
        "OE_STUDIO_PUBLISHER",
      ],
    ] as const) {
      const result = check("source", fixture);
      assert.notEqual(result.status, 0);
      assert.ok(result.stderr.includes(reason), result.stderr);
    }
  },
);
