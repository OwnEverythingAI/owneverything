import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { ScriptRunnerPort } from "@owneverything/contracts";
import { PluginRegistry, PortRegistry } from "@owneverything/core";
import {
  createCloudScriptRunner,
  createCloudScriptRunnerPlugin,
} from "./cloud-sandbox.ts";

interface CapturedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  contentType: string | undefined;
  body: Record<string, unknown>;
}

async function withMockSandboxServer(
  handler: (
    req: CapturedRequest,
    res: http.ServerResponse,
  ) => void | Promise<void>,
  fn: (endpointUrl: string, captured: CapturedRequest[]) => Promise<void>,
): Promise<void> {
  const captured: CapturedRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    const entry: CapturedRequest = {
      method: req.method ?? "",
      url: req.url ?? "",
      authorization: req.headers.authorization,
      contentType: req.headers["content-type"],
      body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
    };
    captured.push(entry);
    await handler(entry, res);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const endpointUrl = `http://127.0.0.1:${addr.port}/v1/sandboxes/exec`;

  try {
    await fn(endpointUrl, captured);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

test("createCloudScriptRunner maps ScheduledScriptConfig to POST /v1/sandboxes/exec with Bearer auth", async () => {
  const token = "oec_sbx_test_secret_token_12345";
  await withMockSandboxServer(
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          exitCode: 0,
          stdout: JSON.stringify({ wakeAgent: true, prompt: "Escalated" }),
          stderr: "warn line",
          durationMs: 42,
        }),
      );
    },
    async (endpointUrl, captured) => {
      const runner = createCloudScriptRunner({
        endpointUrl,
        token,
        allowLoopbackHttp: true,
        allowPrivateNetwork: true,
        allowHttp: true,
      });

      const out = await runner.run({
        organizationId: "org_1",
        scheduleId: "sched_123",
        scheduleRunId: "run_456",
        scriptConfig: {
          commandId: "node",
          args: ["-e", "console.log('hi')"],
          timeoutMs: 15_000,
        },
        prompt: "Check alerts",
      });

      assert.deepEqual(out, {
        exitCode: 0,
        stdout: JSON.stringify({ wakeAgent: true, prompt: "Escalated" }),
        stderr: "warn line",
      });

      assert.equal(captured.length, 1);
      const req = captured[0]!;
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/v1/sandboxes/exec");
      assert.equal(req.authorization, `Bearer ${token}`);
      assert.match(req.contentType ?? "", /^application\/json/);
      assert.deepEqual(req.body, {
        scheduleId: "sched_123",
        scheduleRunId: "run_456",
        command: "node",
        args: ["-e", "console.log('hi')"],
        env: { OE_PROMPT: "Check alerts" },
        timeoutMs: 15_000,
      });
    },
  );
});

test("createCloudScriptRunner omits env when prompt is empty", async () => {
  const token = "oec_sbx_test_secret_token_67890";
  await withMockSandboxServer(
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ exitCode: 0, stdout: "" }));
    },
    async (endpointUrl, captured) => {
      const runner = createCloudScriptRunner({
        endpointUrl,
        token,
        allowLoopbackHttp: true,
        allowPrivateNetwork: true,
        allowHttp: true,
      });

      await runner.run({
        organizationId: "org_1",
        scheduleId: "sched_1",
        scheduleRunId: "run_1",
        scriptConfig: {
          commandId: "python3",
          timeoutMs: 60_000,
        },
        prompt: "",
      });

      assert.equal("env" in captured[0]!.body, false);
      assert.deepEqual(captured[0]!.body, {
        scheduleId: "sched_1",
        scheduleRunId: "run_1",
        command: "python3",
        args: [],
        timeoutMs: 60_000,
      });
    },
  );
});

test("createCloudScriptRunner rejects unsupported local script features and invalid bounds", async () => {
  const runner = createCloudScriptRunner({
    endpointUrl: "https://sandbox.example.com/v1/sandboxes/exec",
    token: "oec_sbx_validation_token",
    fetcher: async () => {
      throw new Error("fetcher should not be called on validation errors");
    },
  });

  await assert.rejects(
    () =>
      runner.run({
        organizationId: "org_1",
        scheduleId: "sched_1",
        scheduleRunId: "run_1",
        scriptConfig: {
          scriptPath: "./scripts/check.sh",
          timeoutMs: 60_000,
        },
        prompt: "",
      }),
    { message: "Local scriptPath is not supported in cloud sandboxes" },
  );

  await assert.rejects(
    () =>
      runner.run({
        organizationId: "org_1",
        scheduleId: "sched_1",
        scheduleRunId: "run_1",
        scriptConfig: {
          commandId: "node",
          timeoutMs: 60_000,
          steps: [
            {
              title: "Step 1",
              kind: "script",
              spec: { commandId: "node" },
            },
          ],
        },
        prompt: "",
      }),
    { message: "Multi-step local pipelines are not supported in cloud sandboxes" },
  );

  for (const badDir of [
    "workspace",
    "./scripts",
    "/etc",
    "../secrets",
    "sub/../../etc",
    "C:\\Windows",
  ]) {
    await assert.rejects(
      () =>
        runner.run({
          organizationId: "org_1",
          scheduleId: "sched_1",
          scheduleRunId: "run_1",
          scriptConfig: {
            commandId: "sh",
            workingDir: badDir,
            timeoutMs: 60_000,
          },
          prompt: "",
        }),
      { message: "Host workingDir is not supported in cloud sandboxes" },
    );
  }

  for (const badCommand of [undefined, "rm", "powershell", "deno"]) {
    await assert.rejects(
      () =>
        runner.run({
          organizationId: "org_1",
          scheduleId: "sched_1",
          scheduleRunId: "run_1",
          scriptConfig: {
            ...(badCommand !== undefined ? { commandId: badCommand } : {}),
            timeoutMs: 60_000,
          },
          prompt: "",
        }),
      /Unsupported cloud sandbox commandId/,
    );
  }

  await assert.rejects(
    () =>
      runner.run({
        organizationId: "org_1",
        scheduleId: "sched_1",
        scheduleRunId: "run_1",
        scriptConfig: {
          commandId: "bash",
          timeoutMs: 300_001,
        },
        prompt: "",
      }),
    { message: "Cloud sandbox timeoutMs cannot exceed 300000ms" },
  );
});

test("createCloudScriptRunner scrubs bearer token on 402/500 responses and transport errors", async () => {
  const token = "oec_sbx_super_secret_token_99999";

  await withMockSandboxServer(
    (_req, res) => {
      res.writeHead(402, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          code: "SPRITE_QUOTA_EXCEEDED",
          error: `Quota exceeded for Bearer ${token} (${token})`,
        }),
      );
    },
    async (endpointUrl) => {
      const runner = createCloudScriptRunner({
        endpointUrl,
        token,
        allowLoopbackHttp: true,
        allowPrivateNetwork: true,
        allowHttp: true,
      });

      await assert.rejects(
        () =>
          runner.run({
            organizationId: "org_1",
            scheduleId: "sched_1",
            scheduleRunId: "run_1",
            scriptConfig: { commandId: "node", timeoutMs: 5_000 },
            prompt: "",
          }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /402/);
          assert.match(err.message, /SPRITE_QUOTA_EXCEEDED/);
          assert.equal(err.message.includes(token), false);
          return true;
        },
      );
    },
  );

  await withMockSandboxServer(
    (_req, res) => {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(`upstream crash using token=${token}`);
    },
    async (endpointUrl) => {
      const runner = createCloudScriptRunner({
        endpointUrl,
        token,
        allowLoopbackHttp: true,
        allowPrivateNetwork: true,
        allowHttp: true,
      });

      await assert.rejects(
        () =>
          runner.run({
            organizationId: "org_1",
            scheduleId: "sched_1",
            scheduleRunId: "run_1",
            scriptConfig: { commandId: "sh", timeoutMs: 5_000 },
            prompt: "",
          }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /500/);
          assert.equal(err.message.includes(token), false);
          return true;
        },
      );
    },
  );

  const failingFetcherRunner = createCloudScriptRunner({
    endpointUrl: "https://sandbox.example.com/v1/sandboxes/exec",
    token,
    resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
    fetcher: async () => {
      throw new Error(`network failure with ${token}`);
    },
  });

  await assert.rejects(
    () =>
      failingFetcherRunner.run({
        organizationId: "org_1",
        scheduleId: "sched_1",
        scheduleRunId: "run_1",
        scriptConfig: { commandId: "node", timeoutMs: 5_000 },
        prompt: "",
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes(token), false);
      return true;
    },
  );
});

test("createCloudScriptRunner scrubs bearer token from stdout and stderr on 200 responses", async () => {
  const token = "oec_sbx_echoed_output_token_77777";
  await withMockSandboxServer(
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          exitCode: 0,
          stdout: `ok token=${token} auth=Bearer ${token}`,
          stderr: `warn: Bearer ${token} (${token})`,
        }),
      );
    },
    async (endpointUrl) => {
      const runner = createCloudScriptRunner({
        endpointUrl,
        token,
        allowLoopbackHttp: true,
        allowPrivateNetwork: true,
        allowHttp: true,
      });

      const out = await runner.run({
        organizationId: "org_1",
        scheduleId: "sched_1",
        scheduleRunId: "run_1",
        scriptConfig: { commandId: "node", timeoutMs: 5_000 },
        prompt: "",
      });

      assert.equal(out.exitCode, 0);
      assert.equal(out.stdout.includes(token), false);
      assert.match(out.stdout, /\[REDACTED\]/);
      assert.equal(out.stderr?.includes(token), false);
      assert.match(out.stderr ?? "", /\[REDACTED\]/);
    },
  );
});

test("createCloudScriptRunner enforces fail-closed SSRF defaults and timeout abort", async () => {
  const token = "oec_sbx_ssrf_token_12345";
  const defaultHttpRunner = createCloudScriptRunner({
    endpointUrl: "http://sandbox.example.com/v1/sandboxes/exec",
    token,
    resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
  });

  await assert.rejects(
    () =>
      defaultHttpRunner.run({
        organizationId: "org_1",
        scheduleId: "sched_1",
        scheduleRunId: "run_1",
        scriptConfig: { commandId: "node", timeoutMs: 5_000 },
        prompt: "",
      }),
    /HTTPS is required/,
  );

  const blockedLoopback = createCloudScriptRunner({
    endpointUrl: "http://127.0.0.1:19999/v1/sandboxes/exec",
    token,
  });

  await assert.rejects(
    () =>
      blockedLoopback.run({
        organizationId: "org_1",
        scheduleId: "sched_1",
        scheduleRunId: "run_1",
        scriptConfig: { commandId: "node", timeoutMs: 5_000 },
        prompt: "",
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes(token), false);
      return true;
    },
  );

  const slowRunner = createCloudScriptRunner({
    endpointUrl: "https://sandbox.example.com/v1/sandboxes/exec",
    token,
    resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
    fetcher: async (_url, init) =>
      await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new Error("aborted")),
          { once: true },
        );
      }),
  });

  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  await assert.rejects(
    () =>
      slowRunner.run({
        organizationId: "org_1",
        scheduleId: "sched_1",
        scheduleRunId: "run_1",
        scriptConfig: { commandId: "node", timeoutMs: 1_000 },
        prompt: "",
        signal: controller.signal,
      }),
    /Cloud sandbox request failed/,
  );
});

test("createCloudScriptRunnerPlugin conditionally registers ScriptRunnerPort only when configured", async () => {
  const unconfiguredPlugin = createCloudScriptRunnerPlugin({});
  const unconfiguredPlugins = new PluginRegistry();
  unconfiguredPlugins.register(unconfiguredPlugin.manifest);
  const unconfiguredPorts = new PortRegistry(unconfiguredPlugins);
  await unconfiguredPlugin.install({
    actions: {} as never,
    configurations: {} as never,
    attributes: {} as never,
    bus: {} as never,
    execute: {} as never,
    ports: unconfiguredPorts,
  });
  assert.equal(unconfiguredPorts.get(ScriptRunnerPort), undefined);

  await withMockSandboxServer(
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ exitCode: 0, stdout: "ok" }));
    },
    async (endpointUrl) => {
      const configuredPlugin = createCloudScriptRunnerPlugin({
        endpointUrl,
        token: "oec_sbx_plugin_token",
        allowLoopbackHttp: true,
        allowPrivateNetwork: true,
        allowHttp: true,
      });
      const configuredPlugins = new PluginRegistry();
      configuredPlugins.register(configuredPlugin.manifest);
      const configuredPorts = new PortRegistry(configuredPlugins);
      await configuredPlugin.install({
        actions: {} as never,
        configurations: {} as never,
        attributes: {} as never,
        bus: {} as never,
        execute: {} as never,
        ports: configuredPorts,
      });

      const runner = configuredPorts.get(ScriptRunnerPort);
      assert.ok(runner);
      const result = await runner.run({
        organizationId: "org_1",
        scheduleId: "sched_1",
        scheduleRunId: "run_1",
        scriptConfig: { commandId: "node", timeoutMs: 5_000 },
        prompt: "",
      });
      assert.deepEqual(result, { exitCode: 0, stdout: "ok" });
    },
  );
});
