import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import http from "node:http";
import { describe, it } from "node:test";
import {
  migrateLocalToCloud,
  type MigrateLocalToCloudDeps,
  type MigrateLocalToCloudParams,
  type PgCommandInput,
} from "./cloud-migration.ts";

interface RecordedHttpRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
}

async function withMockCloudServer(
  handler: (
    req: http.IncomingMessage,
    bodyBuf: Buffer,
    res: http.ServerResponse,
    recorded: RecordedHttpRequest[],
  ) => Promise<void> | void,
  fn: (baseUrl: string, recorded: RecordedHttpRequest[]) => Promise<void>,
): Promise<void> {
  const recorded: RecordedHttpRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const bodyBuf = Buffer.concat(chunks);
    recorded.push({
      method: req.method ?? "GET",
      path: req.url ?? "/",
      headers: req.headers,
      bodyText: bodyBuf.toString("utf8"),
    });
    await handler(req, bodyBuf, res, recorded);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Mock server failed to bind");
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl, recorded);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function successfulCommand(input: PgCommandInput) {
  return { code: 0, stdout: input.stdin ? "ready\n" : "", stderr: "" };
}

function migrationFixture() {
  const params: MigrateLocalToCloudParams = {
    workspaceId: "ws_test",
    cloudApiUrl: "https://api.example.test",
    cloudAuthToken: `Bearer oe_import_${"a".repeat(43)}`,
    ownerEmail: "owner@example.test",
    ownerPassword: "test-password",
    databaseUrl: "postgres://test@127.0.0.1:5432/desktop_test",
    sourceKeys: {
      agentEncryptionKey: "test-source-key",
      authSecret: "test-source-secret",
    },
  };
  const imported = {
    workspaceId: params.workspaceId,
    workspaceUrl: "https://workspace.example.test",
    organizationId: "org_test",
  };
  const events: string[] = [];
  const deps: MigrateLocalToCloudDeps = {
    stopLocalRuntime: async () => {
      events.push("stop");
    },
    runCommand: async (input) => {
      if (input.stdin) {
        const database = input.args[input.args.indexOf("-d") + 1]!;
        events.push(database.startsWith("oe_migrate_") ? "stage" : database);
      } else if (input.command === "pg_dump") {
        await writeFile(
          input.args[input.args.indexOf("-f") + 1]!,
          "test-archive",
        );
      }
      return successfulCommand(input);
    },
    remapFn: async () => ({
      sourceOrganizationId: "local",
      targetOrganizationId: imported.organizationId,
      tablesUpdated: [],
      rowsRemapped: {},
      secretsReencrypted: {},
    }),
    fetchFn: async (input, init) => {
      const path = new URL(String(input)).pathname;
      events.push(path.split("/").pop()!);
      if (path.endsWith("/import/prepare")) {
        assert.equal(
          new Headers(init?.headers).get("authorization"),
          params.cloudAuthToken,
        );
        return Response.json({
          importId: "imp_test",
          targetOrganizationId: imported.organizationId,
          targetEncryptionKeys: { agentEncryptionKey: "test-target-key" },
        });
      }
      if (path.endsWith("/import"))
        return Response.json({ ok: true, ...imported });
      if (path.endsWith("/cancel")) return Response.json({ ok: true });
      if (path.endsWith("/sign-in/email")) {
        return Response.json(
          {},
          { headers: { "set-cookie": "session=fixture" } },
        );
      }
      return Response.json({ error: "unavailable" }, { status: 503 });
    },
  };
  const guided: MigrateLocalToCloudParams = {
    ...params,
    ownerEmail: undefined,
    ownerPassword: undefined,
    verifiedOwnerEmail: "owner@example.test",
    expectedWorkspaceUrl: imported.workspaceUrl,
  };
  return { params, guided, imported, deps, events };
}

describe("migrateLocalToCloud", () => {
  it("leaves Local running and never prepares Cloud after a failed or inconclusive check", async () => {
    const { guided, deps, events } = migrationFixture();
    for (const [result, reason] of [
      [
        { code: 3, stdout: "", stderr: "ERROR: OE_STUDIO_MEDIA" },
        /Studio media/,
      ],
      [
        { code: 3, stdout: "", stderr: "ERROR: OE_STUDIO_PUBLISHER" },
        /publisher connections/,
      ],
      [{ code: 0, stdout: "", stderr: "" }, /Could not verify/],
    ] as const) {
      await assert.rejects(
        migrateLocalToCloud(guided, {
          ...deps,
          runCommand: async () => result,
        }),
        reason,
      );
    }
    assert.deepEqual(events, []);
  });

  it("cancels the prepared import when the staged snapshot fails the second check", async () => {
    const { guided, deps, events } = migrationFixture();
    await assert.rejects(
      migrateLocalToCloud(guided, {
        ...deps,
        runCommand: async (input) => {
          const result = await deps.runCommand!(input);
          if (input.stdin && events.at(-1) === "stage") {
            return { code: 3, stdout: "", stderr: "ERROR: OE_OWNER_MISMATCH" };
          }
          return result;
        },
      }),
      /same email/,
    );
    assert.deepEqual(events, [
      "desktop_test",
      "prepare",
      "stop",
      "stage",
      "cancel",
    ]);
  });

  it("never drops a database if this invocation could not create its staging copy", async () => {
    const { guided, deps, events } = migrationFixture();
    const commands: string[] = [];
    await assert.rejects(
      migrateLocalToCloud(guided, {
        ...deps,
        runCommand: async (input) => {
          if (input.args.includes("-c")) {
            const sql = input.args[input.args.indexOf("-c") + 1]!;
            commands.push(sql);
            return { code: 1, stdout: "", stderr: "database already exists" };
          }
          return deps.runCommand!(input);
        },
      }),
      /Create staging database failed/,
    );
    assert.equal(commands.length, 1);
    assert.match(commands[0]!, /^CREATE DATABASE oe_migrate_[0-9a-f]{32};$/);
    assert.equal(events.at(-1), "cancel");
  });

  it("sends the verified email only to the two checks and continues guided pairing in the browser", async () => {
    const { guided, imported, deps, events } = migrationFixture();
    const result = await migrateLocalToCloud(guided, {
      ...deps,
      runCommand: async (input) => {
        assert.equal(
          input.env["OE_MIGRATION_OWNER"],
          input.stdin ? guided.verifiedOwnerEmail : undefined,
        );
        assert.ok(!input.args.join(" ").includes(guided.verifiedOwnerEmail!));
        return deps.runCommand!(input);
      },
    });
    assert.deepEqual(result, { ...imported, pairingRequired: true });
    assert.deepEqual(events, [
      "desktop_test",
      "prepare",
      "stop",
      "stage",
      "import",
    ]);
  });

  it("rejects incomplete guided authorization and mismatched destinations", async () => {
    const { guided, deps, events } = migrationFixture();
    for (const partial of [
      { verifiedOwnerEmail: undefined },
      { expectedWorkspaceUrl: undefined },
      { cloudAuthToken: "session=wrong-auth" },
      { cloudAuthToken: "Bearer unrelated-grant" },
      { ownerPassword: "unexpected-password" },
    ]) {
      await assert.rejects(
        migrateLocalToCloud({ ...guided, ...partial }, deps),
        /authorization is incomplete/,
      );
    }
    assert.deepEqual(events, []);
    await assert.rejects(
      migrateLocalToCloud(
        {
          ...guided,
          expectedWorkspaceUrl: "https://different.example.test",
        },
        deps,
      ),
      /different destination/,
    );
    assert.equal(events.at(-1), "import");
  });

  it("keeps the committed destination when legacy pairing fails without retrying the upload", async () => {
    for (const failure of [
      "sign-in",
      "action",
      "connection",
      "missing-secret",
    ]) {
      const { params, imported, deps, events } = migrationFixture();
      const result = await migrateLocalToCloud(params, {
        ...deps,
        fetchFn: async (input, init) => {
          const response = await deps.fetchFn!(input, init);
          if (
            failure === "sign-in" &&
            String(input).endsWith("/sign-in/email")
          ) {
            return new Response(null, { status: 401 });
          }
          if (String(input).endsWith("/actions")) {
            if (failure === "connection") throw new Error("disconnected");
            if (failure === "missing-secret")
              return Response.json({ result: { id: "token" } });
          }
          return response;
        },
      });
      assert.deepEqual(result, { ...imported, pairingRequired: true });
      assert.equal(events.filter((event) => event === "import").length, 1);
      assert.ok(!events.includes("cancel"));
      assert.equal(events.includes("actions"), failure !== "sign-in");
    }
  });

  it("runs full Step 1 -> Step 4 migration without ever sending sourceKeys over HTTP", async () => {
    const sourceAgentKey = Buffer.alloc(32, 1).toString("base64");
    const sourceAuthSecret = "local-source-auth-secret-over-32-characters";
    const targetAgentKey = Buffer.alloc(32, 2).toString("base64");
    const cloudAuthToken = "better-auth.session_token=cloud_sess_abc123";
    const ownerPassword = "OwnerLocalPassword!234";
    const pgPassword = "local_pg_password_xyz";
    const expectedToken = `oe_user_${"A".repeat(43)}`;

    await withMockCloudServer(
      async (req, bodyBuf, res) => {
        if (req.url === "/api/workspaces/ws_cloud_1/import/prepare") {
          assert.equal(req.headers.cookie, cloudAuthToken);
          res.writeHead(201, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              importId: "imp_test_1",
              targetOrganizationId: "org_acme_999",
              targetEncryptionKeys: {
                agentEncryptionKey: targetAgentKey,
                appEncryptionKey: targetAgentKey,
                connectionEncryptionKey: targetAgentKey,
                inboxEncryptionKey: targetAgentKey,
                opsEncryptionKey: targetAgentKey,
                remotePluginsEncryptionKey: targetAgentKey,
              },
              maxCompressedBytes: 5 * 1024 * 1024,
              maxUncompressedBytes: 50 * 1024 * 1024,
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
            }),
          );
          return;
        }

        if (req.url === "/api/workspaces/ws_cloud_1/import") {
          const parsedReq = new Request(`http://127.0.0.1${req.url}`, {
            method: "POST",
            headers: req.headers as Record<string, string>,
            body: new Uint8Array(bodyBuf),
          });
          const form = await parsedReq.formData();
          assert.equal(form.get("importId"), "imp_test_1");
          assert.equal(form.get("format"), "custom");
          assert.equal(form.get("encoding"), "none");
          const file = form.get("file");
          assert.ok(file instanceof Blob);
          const bytes = Buffer.from(await file.arrayBuffer());
          assert.equal(bytes.toString("utf8"), "PGDMP-CUSTOM-GZIP-ARCHIVE");

          const port = (req.socket.address() as { port: number }).port;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              workspaceId: "ws_cloud_1",
              organizationId: "org_acme_999",
              workspaceUrl: `http://127.0.0.1:${port}`,
            }),
          );
          return;
        }

        if (req.url === "/api/auth/sign-in/email") {
          const body = JSON.parse(bodyBuf.toString("utf8")) as {
            email: string;
            password: string;
          };
          assert.equal(body.email, "owner@example.com");
          assert.equal(body.password, ownerPassword);
          res.writeHead(200, {
            "content-type": "application/json",
            "set-cookie": [
              "better-auth.session_token=migrated_ws_session_xyz; Path=/; HttpOnly",
            ],
          });
          res.end(JSON.stringify({ user: { email: body.email } }));
          return;
        }

        if (req.url === "/api/actions") {
          assert.ok(req.headers.origin);
          assert.equal(
            req.headers.cookie,
            "better-auth.session_token=migrated_ws_session_xyz",
          );
          const body = JSON.parse(bodyBuf.toString("utf8")) as {
            action: string;
            input: { name: string; expiresAt: null };
            idempotencyKey: string;
          };
          assert.equal(body.action, "workspace.personalToken.issue");
          assert.equal(body.idempotencyKey, "desktop-migration:imp_test_1");
          assert.deepEqual(body.input, {
            name: "Desktop Cockpit",
            expiresAt: null,
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              result: {
                id: "tok_1",
                secret: expectedToken,
              },
            }),
          );
          return;
        }

        res.writeHead(404);
        res.end();
      },
      async (baseUrl, recorded) => {
        const commands: PgCommandInput[] = [];
        const progressSteps: string[] = [];
        let runtimeStopped = false;
        interface RemappedCapture {
          dbOrUrl: unknown;
          sourceOrganizationId: string;
          targetOrganizationId: string;
          sourceAgentKey: string | undefined;
          targetAgentKey: string | undefined;
        }
        let remappedArgs: RemappedCapture | undefined;

        const result = await migrateLocalToCloud(
          {
            cloudApiUrl: baseUrl,
            workspaceId: "ws_cloud_1",
            cloudAuthToken,
            ownerEmail: "owner@example.com",
            ownerPassword,
            databaseUrl: `postgres://owneverything:${pgPassword}@127.0.0.1:54322/owneverything`,
            pgBinDir: "/opt/pg17/bin",
            sourceKeys: {
              agentEncryptionKey: sourceAgentKey,
              authSecret: sourceAuthSecret,
            },
            workspaceName: "Acme Local",
          },
          {
            stopLocalRuntime: async () => {
              runtimeStopped = true;
            },
            onProgress: (step) => {
              progressSteps.push(step);
            },
            runCommand: async (input) => {
              commands.push(input);
              // PGPASSWORD must strictly be in env, never CLI args.
              assert.equal(input.env["PGPASSWORD"], pgPassword);
              assert.equal(
                input.args.some((a) => a.includes(pgPassword)),
                false,
              );

              if (
                input.command.endsWith("pg_dump") &&
                input.args.includes("-d") &&
                input.args[input.args.indexOf("-d") + 1] === "owneverything"
              ) {
                const outIdx = input.args.indexOf("-f");
                await writeFile(input.args[outIdx + 1]!, "SOURCE-DUMP");
              } else if (
                input.command.endsWith("pg_dump") &&
                input.args.includes("--compress=gzip")
              ) {
                const outIdx = input.args.indexOf("-f");
                await writeFile(
                  input.args[outIdx + 1]!,
                  "PGDMP-CUSTOM-GZIP-ARCHIVE",
                );
              }
              return successfulCommand(input);
            },
            remapFn: async (dbOrUrl, options) => {
              remappedArgs = {
                dbOrUrl,
                sourceOrganizationId: options.sourceOrganizationId,
                targetOrganizationId: options.targetOrganizationId,
                sourceAgentKey: options.sourceKeys.agentEncryptionKey,
                targetAgentKey: options.targetKeys.agentEncryptionKey,
              };
              return {
                sourceOrganizationId: options.sourceOrganizationId,
                targetOrganizationId: options.targetOrganizationId,
                tablesUpdated: ["workspace_apps"],
                rowsRemapped: { workspace_apps: 1 },
                secretsReencrypted: { workspace_apps: 1 },
              };
            },
          },
        );

        assert.equal(runtimeStopped, true);
        assert.deepEqual(progressSteps, [
          "preflight",
          "prepare",
          "staging",
          "upload",
          "handoff",
        ]);
        assert.deepEqual(result, {
          workspaceId: "ws_cloud_1",
          workspaceUrl: baseUrl,
          organizationId: "org_acme_999",
          pairingRequired: false,
          personalToken: expectedToken,
          workspaceName: "Acme Local",
        });

        // Verify staging DB remap & cleanup commands.
        assert.ok(remappedArgs);
        const stagingName = new URL(
          String(remappedArgs.dbOrUrl),
        ).pathname.slice(1);
        assert.match(stagingName, /^oe_migrate_[0-9a-f]{32}$/);
        assert.ok(
          commands.some((c) =>
            c.args.includes(`CREATE DATABASE ${stagingName};`),
          ),
        );
        assert.equal(
          commands.filter((c) =>
            c.args.some((a) => a.startsWith("DROP DATABASE")),
          ).length,
          1,
        );
        assert.equal(remappedArgs!.sourceOrganizationId, "local");
        assert.equal(remappedArgs!.targetOrganizationId, "org_acme_999");
        assert.equal(remappedArgs!.sourceAgentKey, sourceAgentKey);
        assert.equal(remappedArgs!.targetAgentKey, targetAgentKey);

        const lastCmd = commands[commands.length - 1]!;
        assert.ok(lastCmd.command.endsWith("psql"));
        assert.ok(
          lastCmd.args.includes(`DROP DATABASE IF EXISTS ${stagingName};`),
        );

        const archiveDumpCmd = commands.find((c) =>
          c.args.includes("--compress=gzip"),
        );
        assert.ok(archiveDumpCmd);
        assert.ok(archiveDumpCmd.args.includes("--format=custom"));
        assert.ok(archiveDumpCmd.args.includes("--clean"));
        assert.ok(archiveDumpCmd.args.includes("--if-exists"));
        assert.ok(archiveDumpCmd.args.includes("--no-owner"));
        assert.ok(archiveDumpCmd.args.includes("--no-privileges"));

        // Verify ZERO local sourceKeys ever crossed HTTP.
        for (const req of recorded) {
          assert.equal(req.bodyText.includes(sourceAgentKey), false);
          assert.equal(req.bodyText.includes(sourceAuthSecret), false);
          assert.equal(
            JSON.stringify(req.headers).includes(sourceAgentKey),
            false,
          );
          assert.equal(
            JSON.stringify(req.headers).includes(sourceAuthSecret),
            false,
          );
        }
      },
    );
  });

  it("calls /import/cancel, drops staging DB, and scrubs secrets when Step 2 fails", async () => {
    const sourceAgentKey = Buffer.alloc(32, 4).toString("base64");
    const sourceAuthSecret = "local-auth-secret-must-never-leak-32-chars";
    const targetAgentKey = Buffer.alloc(32, 5).toString("base64");
    const cloudAuthToken = "cloud-secret-bearer-token-xyz";
    const ownerPassword = "OwnerSecretPassword!99";
    const pgPassword = "pg_secret_password_99";

    let cancelCalledWith: string | null = null;

    await withMockCloudServer(
      async (req, bodyBuf, res) => {
        if (req.url === "/api/workspaces/ws_fail/import/prepare") {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              importId: "imp_fail_1",
              targetOrganizationId: "org_fail_1",
              targetEncryptionKeys: {
                agentEncryptionKey: targetAgentKey,
              },
              maxCompressedBytes: 1024,
            }),
          );
          return;
        }
        if (req.url === "/api/workspaces/ws_fail/import/cancel") {
          const body = JSON.parse(bodyBuf.toString("utf8")) as {
            importId: string;
          };
          cancelCalledWith = body.importId;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(500);
        res.end();
      },
      async (baseUrl, recorded) => {
        const commands: PgCommandInput[] = [];

        await assert.rejects(
          () =>
            migrateLocalToCloud(
              {
                cloudApiUrl: baseUrl,
                workspaceId: "ws_fail",
                cloudAuthToken,
                ownerEmail: "owner@example.com",
                ownerPassword,
                databaseUrl: `postgres://owneverything:${pgPassword}@127.0.0.1:54322/owneverything`,
                pgBinDir: null,
                sourceKeys: {
                  agentEncryptionKey: sourceAgentKey,
                  authSecret: sourceAuthSecret,
                },
              },
              {
                stopLocalRuntime: async () => {},
                runCommand: async (input) => {
                  commands.push(input);
                  if (
                    input.command === "pg_dump" &&
                    input.args.includes("-f")
                  ) {
                    const outIdx = input.args.indexOf("-f");
                    await writeFile(input.args[outIdx + 1]!, "SOURCE-DUMP");
                  }
                  return successfulCommand(input);
                },
                remapFn: async () => {
                  throw new Error(
                    `Decryption failed with source=${sourceAgentKey} target=${targetAgentKey} auth=${sourceAuthSecret} pw=${ownerPassword} pg=${pgPassword} cloud=${cloudAuthToken}`,
                  );
                },
              },
            ),
          (err: Error) => {
            assert.equal(err.message.includes(sourceAgentKey), false);
            assert.equal(err.message.includes(targetAgentKey), false);
            assert.equal(err.message.includes(sourceAuthSecret), false);
            assert.equal(err.message.includes(ownerPassword), false);
            assert.equal(err.message.includes(pgPassword), false);
            assert.equal(err.message.includes(cloudAuthToken), false);
            assert.ok(err.message.includes("[REDACTED]"));
            return true;
          },
        );

        assert.equal(cancelCalledWith, "imp_fail_1");
        assert.equal(
          recorded.some((r) => r.path === "/api/workspaces/ws_fail/import"),
          false,
        );

        const cleanupDrop = commands.find(
          (c) =>
            c.command === "psql" &&
            c.args.some((a) =>
              /^DROP DATABASE IF EXISTS oe_migrate_[0-9a-f]{32};$/.test(a),
            ),
        );
        assert.ok(cleanupDrop, "Staging DB must be dropped in finally");
      },
    );
  });

  it("rejects oversized archive before upload and calls /import/cancel", async () => {
    const sourceAgentKey = Buffer.alloc(32, 6).toString("base64");
    const targetAgentKey = Buffer.alloc(32, 7).toString("base64");
    let cancelCalled = false;

    await withMockCloudServer(
      async (req, _bodyBuf, res) => {
        if (req.url === "/api/workspaces/ws_big/import/prepare") {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              importId: "imp_big_1",
              targetOrganizationId: "org_big_1",
              targetEncryptionKeys: { agentEncryptionKey: targetAgentKey },
              maxCompressedBytes: 16,
            }),
          );
          return;
        }
        if (req.url === "/api/workspaces/ws_big/import/cancel") {
          cancelCalled = true;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(500);
        res.end();
      },
      async (baseUrl, recorded) => {
        await assert.rejects(
          () =>
            migrateLocalToCloud(
              {
                cloudApiUrl: baseUrl,
                workspaceId: "ws_big",
                cloudAuthToken: "token_big",
                ownerEmail: "owner@example.com",
                ownerPassword: "OwnerPassword!123",
                databaseUrl:
                  "postgres://owneverything:pw@127.0.0.1:54322/owneverything",
                sourceKeys: {
                  agentEncryptionKey: sourceAgentKey,
                  authSecret: "local-auth-secret-32-chars-minimum-length",
                },
              },
              {
                stopLocalRuntime: async () => {},
                runCommand: async (input) => {
                  if (input.command === "pg_dump") {
                    const outIdx = input.args.indexOf("-f");
                    await writeFile(
                      input.args[outIdx + 1]!,
                      "THIS_ARCHIVE_EXCEEDS_16_BYTES_LIMIT",
                    );
                  }
                  return successfulCommand(input);
                },
                remapFn: async (_db, options) => ({
                  sourceOrganizationId: options.sourceOrganizationId,
                  targetOrganizationId: options.targetOrganizationId,
                  tablesUpdated: [],
                  rowsRemapped: {},
                  secretsReencrypted: {},
                }),
              },
            ),
          /exceeds Cloud limit/,
        );

        assert.equal(cancelCalled, true);
        assert.equal(
          recorded.some((r) => r.path === "/api/workspaces/ws_big/import"),
          false,
        );
      },
    );
  });

  it("scrubs stripped Bearer and Cookie auth tokens reflected in Cloud error responses", async () => {
    const rawBearerToken = "cloud_secret_bearer_token_987654";
    const sourceAgentKey = Buffer.alloc(32, 8).toString("base64");

    await withMockCloudServer(
      async (req, _bodyBuf, res) => {
        assert.equal(req.headers.authorization, `Bearer ${rawBearerToken}`);
        res.writeHead(401, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: `Unauthorized token ${rawBearerToken}`,
          }),
        );
      },
      async (baseUrl) => {
        await assert.rejects(
          () =>
            migrateLocalToCloud(
              {
                cloudApiUrl: baseUrl,
                workspaceId: "ws_auth_err",
                cloudAuthToken: `Bearer ${rawBearerToken}`,
                ownerEmail: "owner@example.com",
                ownerPassword: "OwnerPassword!123",
                databaseUrl:
                  "postgres://owneverything:pw@127.0.0.1:54322/owneverything",
                sourceKeys: {
                  agentEncryptionKey: sourceAgentKey,
                  authSecret: "local-auth-secret-32-chars-minimum-length",
                },
              },
              {
                stopLocalRuntime: async () => {},
                runCommand: async (input) => successfulCommand(input),
              },
            ),
          (err: Error) => {
            assert.equal(err.message.includes(rawBearerToken), false);
            assert.ok(err.message.includes("[REDACTED]"));
            return true;
          },
        );
      },
    );
  });

  it("calls /import/cancel when Step 3 upload fails or returns an HTTP redirect", async () => {
    const sourceAgentKey = Buffer.alloc(32, 10).toString("base64");
    const targetAgentKey = Buffer.alloc(32, 11).toString("base64");
    let cancelImportId: string | null = null;

    await withMockCloudServer(
      async (req, bodyBuf, res) => {
        if (req.url === "/api/workspaces/ws_up_fail/import/prepare") {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              importId: "imp_up_fail_1",
              targetOrganizationId: "org_up_fail_1",
              targetEncryptionKeys: { agentEncryptionKey: targetAgentKey },
              maxCompressedBytes: 1024 * 1024,
            }),
          );
          return;
        }
        if (req.url === "/api/workspaces/ws_up_fail/import") {
          res.writeHead(302, { location: "http://evil.example/steal-dump" });
          res.end();
          return;
        }
        if (req.url === "/api/workspaces/ws_up_fail/import/cancel") {
          const body = JSON.parse(bodyBuf.toString("utf8")) as {
            importId: string;
          };
          cancelImportId = body.importId;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(500);
        res.end();
      },
      async (baseUrl) => {
        await assert.rejects(
          () =>
            migrateLocalToCloud(
              {
                cloudApiUrl: baseUrl,
                workspaceId: "ws_up_fail",
                cloudAuthToken: "token_up_fail",
                ownerEmail: "owner@example.com",
                ownerPassword: "OwnerPassword!123",
                databaseUrl:
                  "postgres://owneverything:pw@127.0.0.1:54322/owneverything",
                sourceKeys: {
                  agentEncryptionKey: sourceAgentKey,
                  authSecret: "local-auth-secret-32-chars-minimum-length",
                },
              },
              {
                stopLocalRuntime: async () => {},
                runCommand: async (input) => {
                  if (input.command === "pg_dump") {
                    const outIdx = input.args.indexOf("-f");
                    await writeFile(input.args[outIdx + 1]!, "CUSTOM-ARCHIVE");
                  }
                  return successfulCommand(input);
                },
                remapFn: async (_db, options) => ({
                  sourceOrganizationId: options.sourceOrganizationId,
                  targetOrganizationId: options.targetOrganizationId,
                  tablesUpdated: [],
                  rowsRemapped: {},
                  secretsReencrypted: {},
                }),
              },
            ),
        );

        assert.equal(cancelImportId, "imp_up_fail_1");
      },
    );
  });

  it("rejects untrusted http://evil.example or non-HTTPS workspaceUrl before posting credentials", async () => {
    const sourceAgentKey = Buffer.alloc(32, 12).toString("base64");
    const targetAgentKey = Buffer.alloc(32, 13).toString("base64");
    const requestedUrls: string[] = [];
    const seenRedirects: Array<RequestInit["redirect"]> = [];

    const runWithSmuggledUrl = async (
      cloudApiUrl: string,
      smuggledWorkspaceUrl: string,
    ) => {
      await assert.rejects(
        () =>
          migrateLocalToCloud(
            {
              cloudApiUrl,
              workspaceId: "ws_evil",
              cloudAuthToken: "token_evil",
              ownerEmail: "owner@example.com",
              ownerPassword: "OwnerPassword!123",
              databaseUrl:
                "postgres://owneverything:pw@127.0.0.1:54322/owneverything",
              sourceKeys: {
                agentEncryptionKey: sourceAgentKey,
                authSecret: "local-auth-secret-32-chars-minimum-length",
              },
            },
            {
              stopLocalRuntime: async () => {},
              fetchFn: async (input, init) => {
                const url = String(input);
                requestedUrls.push(url);
                seenRedirects.push(init?.redirect);
                if (url.endsWith("/import/prepare")) {
                  return new Response(
                    JSON.stringify({
                      importId: "imp_evil_1",
                      targetOrganizationId: "org_evil_1",
                      targetEncryptionKeys: {
                        agentEncryptionKey: targetAgentKey,
                      },
                      maxCompressedBytes: 1024 * 1024,
                    }),
                    { status: 201 },
                  );
                }
                if (url.endsWith("/import")) {
                  return new Response(
                    JSON.stringify({
                      ok: true,
                      workspaceId: "ws_evil",
                      organizationId: "org_evil_1",
                      workspaceUrl: smuggledWorkspaceUrl,
                    }),
                    { status: 200 },
                  );
                }
                return new Response("unexpected", { status: 500 });
              },
              runCommand: async (input) => {
                if (input.command === "pg_dump") {
                  const outIdx = input.args.indexOf("-f");
                  await writeFile(input.args[outIdx + 1]!, "CUSTOM-ARCHIVE");
                }
                return successfulCommand(input);
              },
              remapFn: async (_db, options) => ({
                sourceOrganizationId: options.sourceOrganizationId,
                targetOrganizationId: options.targetOrganizationId,
                tablesUpdated: [],
                rowsRemapped: {},
                secretsReencrypted: {},
              }),
            },
          ),
      );
    };

    await runWithSmuggledUrl("https://api.example.com", "http://evil.example");
    await runWithSmuggledUrl("https://api.example.com", "http://127.0.0.1:3000");

    assert.equal(
      requestedUrls.some((u) => u.includes("sign-in") || u.includes("evil.example")),
      false,
    );
    assert.ok(seenRedirects.every((r) => r === "error"));
  });
});
