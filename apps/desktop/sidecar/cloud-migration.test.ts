import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import http from "node:http";
import { describe, it } from "node:test";
import {
  migrateLocalToCloud,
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

describe("migrateLocalToCloud", () => {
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
          };
          assert.equal(body.action, "workspace.personalToken.issue");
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
              return { code: 0, stdout: "", stderr: "" };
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
          "prepare",
          "staging",
          "upload",
          "handoff",
        ]);
        assert.deepEqual(result, {
          workspaceId: "ws_cloud_1",
          workspaceUrl: baseUrl,
          organizationId: "org_acme_999",
          personalToken: expectedToken,
          workspaceName: "Acme Local",
        });

        // Verify staging DB remap & cleanup commands.
        assert.ok(remappedArgs);
        assert.equal(
          String(remappedArgs!.dbOrUrl),
          `postgres://owneverything:${pgPassword}@127.0.0.1:54322/owneverything_migrate_staging`,
        );
        assert.equal(remappedArgs!.sourceOrganizationId, "local");
        assert.equal(remappedArgs!.targetOrganizationId, "org_acme_999");
        assert.equal(remappedArgs!.sourceAgentKey, sourceAgentKey);
        assert.equal(remappedArgs!.targetAgentKey, targetAgentKey);

        const lastCmd = commands[commands.length - 1]!;
        assert.ok(lastCmd.command.endsWith("psql"));
        assert.ok(
          lastCmd.args.includes(
            "DROP DATABASE IF EXISTS owneverything_migrate_staging;",
          ),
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
                  return { code: 0, stdout: "", stderr: "" };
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
            c.args.includes(
              "DROP DATABASE IF EXISTS owneverything_migrate_staging;",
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
                  return { code: 0, stdout: "", stderr: "" };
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
                  return { code: 0, stdout: "", stderr: "" };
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
                return { code: 0, stdout: "", stderr: "" };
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
