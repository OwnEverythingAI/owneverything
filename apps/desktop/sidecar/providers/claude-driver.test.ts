import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type {
  Options as ClaudeSdkOptions,
  Query,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { OE_LEDGER_MARKER, ProcessLedger } from "../process-ledger.ts";
import { ThreadStore } from "../store/thread-store.ts";
import {
  ClaudeCodeDriver,
  type ClaudeQueryFn,
  MAX_CLAUDE_VERSION_EXCLUSIVE,
  MIN_CLAUDE_VERSION,
  buildClaudeDiscoveryEnv,
  buildClaudeProfileSdkOptions,
  claudeModelLabel,
  evaluateClaudeCanUseTool,
  isClaudeVersionSupported,
  resolveClaudeBinary,
  sanitizeClaudeDiscoveryConfig,
  scrubClaudeSpawnEnv,
} from "./claude-driver.ts";
import { ProviderRegistry } from "./registry.ts";
import { SessionPool } from "./session-pool.ts";
import type { DriverSessionEvent, ExecutionPolicy } from "./types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

function writeMockClaudeBinary(
  dir: string,
  scriptBody: string,
  options: { readonly versionOutput?: string } = {},
): string {
  const versionOutput = options.versionOutput ?? "2.1.341 (Claude Code)";
  const filePath = path.join(dir, "claude");
  const fullScript = `#!${process.execPath}
"use strict";
const fs = require("node:fs");
const path = require("node:path");

if (process.argv.includes("--version")) {
  process.stdout.write(${JSON.stringify(versionOutput + "\n")});
  process.exit(0);
}

${scriptBody}
`;
  fs.writeFileSync(filePath, fullScript, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

const BUSINESS_POLICY: ExecutionPolicy = {
  capabilityProfile: "business",
  workspaceAuthority: {
    read: "allow",
    internal_write: "allow",
    external_effect: "confirm",
    destructive: "confirm",
    admin: "confirm",
  },
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("ClaudeCodeDriver", () => {
  it("resolves binary safely and enforces Claude Code version bounds (>= 2.1.326, < 3.0.0)", async () => {
    const okDir = makeTempDir("oe-claude-ok-");
    const oldDir = makeTempDir("oe-claude-old-");
    const futureDir = makeTempDir("oe-claude-future-");
    const badDir = makeTempDir("oe-claude-bad-");

    const okBin = writeMockClaudeBinary(okDir, "process.exit(0);");
    writeMockClaudeBinary(oldDir, "process.exit(0);", {
      versionOutput: "2.1.325 (Claude Code)",
    });
    writeMockClaudeBinary(futureDir, "process.exit(0);", {
      versionOutput: "3.0.0 (Claude Code)",
    });
    writeMockClaudeBinary(badDir, "process.exit(0);", {
      versionOutput: "unknown",
    });

    assert.equal(MIN_CLAUDE_VERSION, "2.1.326");
    assert.equal(MAX_CLAUDE_VERSION_EXCLUSIVE, "3.0.0");
    assert.equal(isClaudeVersionSupported({ major: 2, minor: 1, patch: 341 }), true);
    assert.equal(isClaudeVersionSupported({ major: 2, minor: 1, patch: 325 }), false);
    assert.equal(isClaudeVersionSupported({ major: 3, minor: 0, patch: 0 }), false);
    assert.equal(
      isClaudeVersionSupported({ major: 3, minor: 0, patch: 0 }, true),
      true,
    );

    const badOverride = resolveClaudeBinary(okDir, "../claude");
    assert.ok("error" in badOverride);
    const relOverride = resolveClaudeBinary(okDir, "claude");
    assert.ok("error" in relOverride);

    const driver = new ClaudeCodeDriver();
    const okHealth = await driver.probe(okDir);
    assert.equal(okHealth.available, true);
    assert.equal(okHealth.binaryPath, okBin);
    assert.equal(okHealth.version, "2.1.341 (Claude Code)");

    const oldHealth = await driver.probe(oldDir);
    assert.equal(oldHealth.available, false);
    assert.equal(oldHealth.errorCode, "PROTOCOL_ERROR");

    const futureHealth = await driver.probe(futureDir);
    assert.equal(futureHealth.available, false);
    assert.equal(futureHealth.errorCode, "PROTOCOL_ERROR");

    const badHealth = await driver.probe(badDir);
    assert.equal(badHealth.available, false);
    assert.equal(badHealth.errorCode, "PROTOCOL_ERROR");

    const unverified = new ClaudeCodeDriver({ allowUnverifiedVersion: true });
    assert.equal((await unverified.probe(futureDir)).available, true);

    const registry = new ProviderRegistry();
    assert.ok(registry.getDriver("claude") instanceof ClaudeCodeDriver);
  });

  it("builds strict SDK profile options and scrubs sensitive env vars without --bare", () => {
    const bizOpts = buildClaudeProfileSdkOptions("business", true);
    assert.deepEqual(bizOpts.tools, []);
    assert.deepEqual(bizOpts.settingSources, []);
    assert.equal(bizOpts.strictMcpConfig, true);
    assert.equal(bizOpts.permissionMode, "default");
    assert.deepEqual(bizOpts.extraArgs, { restricted: null });
    assert.deepEqual(bizOpts.allowedTools, []);
    assert.ok(bizOpts.disallowedTools?.includes("Bash"));
    assert.ok(bizOpts.disallowedTools?.includes("Read"));
    assert.ok(bizOpts.disallowedTools?.includes("Edit"));

    const readOpts = buildClaudeProfileSdkOptions("folder-read", true);
    assert.deepEqual(readOpts.tools, ["Read", "Glob", "Grep"]);
    assert.deepEqual(readOpts.settingSources, []);
    assert.equal(readOpts.strictMcpConfig, true);
    assert.deepEqual(readOpts.allowedTools, []);
    assert.ok(readOpts.disallowedTools?.includes("Write"));
    assert.ok(readOpts.disallowedTools?.includes("Bash"));

    const writeOpts = buildClaudeProfileSdkOptions("folder-write", true);
    assert.deepEqual(writeOpts.tools, [
      "Read",
      "Glob",
      "Grep",
      "Edit",
      "Write",
      "MultiEdit",
      "NotebookEdit",
    ]);
    assert.ok(writeOpts.disallowedTools?.includes("Bash"));
    assert.ok(writeOpts.disallowedTools?.includes("WebFetch"));
    assert.deepEqual(writeOpts.allowedTools, []);

    const execOpts = buildClaudeProfileSdkOptions("code-execution", true);
    assert.deepEqual(execOpts.tools, { type: "preset", preset: "claude_code" });
    assert.deepEqual(execOpts.allowedTools, []);

    for (const profile of [
      "business",
      "folder-read",
      "folder-write",
      "code-execution",
    ] as const) {
      for (const hasMcp of [true, false]) {
        const opts = buildClaudeProfileSdkOptions(profile, hasMcp);
        assert.ok(!opts.allowedTools?.includes("Read"));
        assert.ok(!opts.allowedTools?.includes("Glob"));
        assert.ok(!opts.allowedTools?.includes("Grep"));
        assert.deepEqual(opts.allowedTools, []);
      }
    }

    const scrubbedBusiness = scrubClaudeSpawnEnv(
      {
        PATH: "/usr/bin:/bin",
        HOME: "/Users/test",
        SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
        ANTHROPIC_API_KEY: "sk-ant-ok",
        CLAUDE_CODE_USE_BEDROCK: "0",
        OWNEVERYTHING_LOCAL_MASTER_KEY: "leaked",
        PGPASSWORD: "leaked",
        STRIPE_SECRET_KEY: "leaked",
        OPENAI_API_KEY: "leaked",
        GEMINI_API_KEY: "leaked",
        DATABASE_URL: "postgres://leaked",
      },
      {
        resolvedPath: "/custom/bin",
        ledgerMarker: "oe-proc-test-123",
        capabilityProfile: "business",
      },
    );

    assert.equal(scrubbedBusiness["PATH"], "/custom/bin");
    assert.equal(scrubbedBusiness["SSH_AUTH_SOCK"], undefined);
    assert.equal(scrubbedBusiness["ANTHROPIC_API_KEY"], "sk-ant-ok");
    assert.equal(scrubbedBusiness["CLAUDE_CODE_USE_BEDROCK"], "0");
    assert.equal(scrubbedBusiness[OE_LEDGER_MARKER], "oe-proc-test-123");
    assert.equal(scrubbedBusiness["OWNEVERYTHING_LOCAL_MASTER_KEY"], undefined);
    assert.equal(scrubbedBusiness["PGPASSWORD"], undefined);
    assert.equal(scrubbedBusiness["STRIPE_SECRET_KEY"], undefined);
    assert.equal(scrubbedBusiness["OPENAI_API_KEY"], undefined);
    assert.equal(scrubbedBusiness["GEMINI_API_KEY"], undefined);
    assert.equal(scrubbedBusiness["DATABASE_URL"], undefined);

    const scrubbedCodeExec = scrubClaudeSpawnEnv(
      { SSH_AUTH_SOCK: "/tmp/ssh-agent.sock" },
      {
        resolvedPath: "/custom/bin",
        ledgerMarker: "oe-proc-test-456",
        capabilityProfile: "code-execution",
      },
    );
    assert.equal(scrubbedCodeExec["SSH_AUTH_SOCK"], "/tmp/ssh-agent.sock");
  });

  it("enforces fail-closed canUseTool policy across business, folder-read, and folder-write profiles", async () => {
    const cwd = makeTempDir("oe-claude-cwd-");
    const outsideDir = makeTempDir("oe-claude-out-");
    const insideFile = path.join(cwd, "notes.txt");
    const outsideFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(insideFile, "ok");
    fs.writeFileSync(outsideFile, "secret");

    const baseOpts = {
      signal: new AbortController().signal,
      toolUseID: "tu-1",
      requestId: "req-1",
    };

    // business allows ONLY mcp__owneverything__* with verified initialize source "dynamic"
    const bizAllowDynamic = await evaluateClaudeCanUseTool({
      capabilityProfile: "business",
      cwd,
      toolName: "mcp__owneverything__crm_deal_search",
      input: { query: "Acme" },
      options: {
        ...baseOpts,
        mcpServer: { name: "owneverything", source: "dynamic" },
      },
    });
    assert.equal(bizAllowDynamic.behavior, "allow");

    // Missing mcpServer / missing source / hasMcpServer=false MUST fail closed
    const bizDenyMissingMcpServer = await evaluateClaudeCanUseTool({
      capabilityProfile: "business",
      cwd,
      toolName: "mcp__owneverything__crm_deal_search",
      input: { query: "Acme" },
      options: baseOpts,
    });
    assert.equal(bizDenyMissingMcpServer.behavior, "deny");

    const bizDenyNoMcpSession = await evaluateClaudeCanUseTool({
      capabilityProfile: "business",
      cwd,
      toolName: "mcp__owneverything__crm_deal_search",
      input: { query: "Acme" },
      hasMcpServer: false,
      options: {
        ...baseOpts,
        mcpServer: { name: "owneverything", source: "dynamic" },
      },
    });
    assert.equal(bizDenyNoMcpSession.behavior, "deny");

    for (const untrustedSource of [
      "plugin",
      "project",
      "user",
      "local",
      "sdk",
      "managed",
    ]) {
      const denied = await evaluateClaudeCanUseTool({
        capabilityProfile: "business",
        cwd,
        toolName: "mcp__owneverything__crm_deal_search",
        input: {},
        options: {
          ...baseOpts,
          mcpServer: { name: "owneverything", source: untrustedSource },
        },
      });
      assert.equal(denied.behavior, "deny");
    }

    const bizBashDeny = await evaluateClaudeCanUseTool({
      capabilityProfile: "business",
      cwd,
      toolName: "Bash",
      input: { command: "cat ~/.ssh/id_rsa" },
      options: baseOpts,
    });
    assert.equal(bizBashDeny.behavior, "deny");

    const bizReadDeny = await evaluateClaudeCanUseTool({
      capabilityProfile: "business",
      cwd,
      toolName: "Read",
      input: { file_path: insideFile },
      options: baseOpts,
    });
    assert.equal(bizReadDeny.behavior, "deny");

    // folder-read allows Read inside cwd, rejects outside, rejects bad Glob/Grep patterns, rejects Edit
    const readIn = await evaluateClaudeCanUseTool({
      capabilityProfile: "folder-read",
      cwd,
      toolName: "Read",
      input: { file_path: insideFile },
      options: baseOpts,
    });
    assert.equal(readIn.behavior, "allow");

    const readOut = await evaluateClaudeCanUseTool({
      capabilityProfile: "folder-read",
      cwd,
      toolName: "Read",
      input: { file_path: outsideFile },
      options: baseOpts,
    });
    assert.equal(readOut.behavior, "deny");

    const globTraversalDeny = await evaluateClaudeCanUseTool({
      capabilityProfile: "folder-read",
      cwd,
      toolName: "Glob",
      input: { pattern: "../**/*.txt" },
      options: baseOpts,
    });
    assert.equal(globTraversalDeny.behavior, "deny");

    const grepAbsPatternDeny = await evaluateClaudeCanUseTool({
      capabilityProfile: "folder-read",
      cwd,
      toolName: "Grep",
      input: { pattern: "/etc/passwd" },
      options: baseOpts,
    });
    assert.equal(grepAbsPatternDeny.behavior, "deny");

    const globTildeDeny = await evaluateClaudeCanUseTool({
      capabilityProfile: "folder-read",
      cwd,
      toolName: "Glob",
      input: { pattern: "~/.ssh/*" },
      options: baseOpts,
    });
    assert.equal(globTildeDeny.behavior, "deny");

    const grepTildeDeny = await evaluateClaudeCanUseTool({
      capabilityProfile: "folder-read",
      cwd,
      toolName: "Grep",
      input: { pattern: "~" },
      options: baseOpts,
    });
    assert.equal(grepTildeDeny.behavior, "deny");

    const editDeny = await evaluateClaudeCanUseTool({
      capabilityProfile: "folder-read",
      cwd,
      toolName: "Edit",
      input: { file_path: insideFile },
      options: baseOpts,
    });
    assert.equal(editDeny.behavior, "deny");

    // folder-write allows contained Edit behind confirmation, coerces session destination,
    // and DENIES Bash or out-of-folder Edit without even prompting!
    let promptedInFolderWriteDenied = false;
    const folderWriteBashDeny = await evaluateClaudeCanUseTool({
      capabilityProfile: "folder-write",
      cwd,
      toolName: "Bash",
      input: { command: "rm -rf ." },
      options: baseOpts,
      requestInteraction: async () => {
        promptedInFolderWriteDenied = true;
        return { decision: "approve" };
      },
    });
    assert.equal(folderWriteBashDeny.behavior, "deny");
    assert.equal(promptedInFolderWriteDenied, false);

    const folderWriteOutsideDeny = await evaluateClaudeCanUseTool({
      capabilityProfile: "folder-write",
      cwd,
      toolName: "Edit",
      input: { file_path: outsideFile },
      options: baseOpts,
      requestInteraction: async () => {
        promptedInFolderWriteDenied = true;
        return { decision: "approve" };
      },
    });
    assert.equal(folderWriteOutsideDeny.behavior, "deny");
    assert.equal(promptedInFolderWriteDenied, false);

    // Writes under .git/ (case-insensitive) or via an in-folder symlink to .git/hooks MUST be denied immediately without prompting
    fs.mkdirSync(path.join(cwd, ".git", "hooks"), { recursive: true });
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.symlinkSync(
      path.join("..", ".git", "hooks"),
      path.join(cwd, "src", "alias"),
    );
    for (const dotGitTarget of [
      path.join(cwd, ".git", "config"),
      path.join(cwd, ".git", "hooks", "post-checkout"),
      path.join(cwd, ".GIT", "hooks", "pre-commit"),
      path.join(cwd, "src", "alias", "post-checkout"),
    ]) {
      const denyGitWrite = await evaluateClaudeCanUseTool({
        capabilityProfile: "folder-write",
        cwd,
        toolName: "Write",
        input: { file_path: dotGitTarget },
        options: baseOpts,
        requestInteraction: async () => {
          promptedInFolderWriteDenied = true;
          return { decision: "approve" };
        },
      });
      assert.equal(denyGitWrite.behavior, "deny");
      assert.equal(promptedInFolderWriteDenied, false);
    }

    // Nonexistent file under a symlinked subdir escaping cwd MUST be denied without prompting
    const escapeSymlink = path.join(cwd, "escape-link");
    fs.symlinkSync(outsideDir, escapeSymlink);
    const folderWriteSymlinkNewFileDeny = await evaluateClaudeCanUseTool({
      capabilityProfile: "folder-write",
      cwd,
      toolName: "Write",
      input: { file_path: path.join(escapeSymlink, "new.txt") },
      options: baseOpts,
      requestInteraction: async () => {
        promptedInFolderWriteDenied = true;
        return { decision: "approve" };
      },
    });
    assert.equal(folderWriteSymlinkNewFileDeny.behavior, "deny");
    assert.equal(promptedInFolderWriteDenied, false);

    // Nonexistent file inside a real subdirectory of cwd (via macOS /var alias) prompts cleanly
    const realSubdir = path.join(cwd, "sub");
    fs.mkdirSync(realSubdir, { recursive: true });
    let promptedRealNewFile = false;
    const folderWriteRealNewFileAllow = await evaluateClaudeCanUseTool({
      capabilityProfile: "folder-write",
      cwd,
      toolName: "Write",
      input: { file_path: path.join(realSubdir, "nested", "new.txt") },
      options: baseOpts,
      requestInteraction: async () => {
        promptedRealNewFile = true;
        return { decision: "approve", input: { scope: "once" } };
      },
    });
    assert.equal(promptedRealNewFile, true);
    assert.equal(folderWriteRealNewFileAllow.behavior, "allow");

    const suggestions = [
      {
        type: "setMode" as const,
        mode: "acceptEdits" as const,
        destination: "userSettings" as const,
      },
    ];
    let capturedFilePermReq: { title: string; payload: Record<string, unknown> } | null = null;
    const writeOnce = await evaluateClaudeCanUseTool({
      capabilityProfile: "folder-write",
      cwd,
      toolName: "Edit",
      input: { file_path: insideFile },
      options: { ...baseOpts, suggestions, decisionReason: "Update notes" },
      requestInteraction: async (req) => {
        capturedFilePermReq = { title: req.title, payload: req.payload };
        return {
          decision: "approve",
          input: { scope: "once" },
        };
      },
    });
    assert.equal(writeOnce.behavior, "allow");
    assert.ok(capturedFilePermReq!.title.includes(insideFile));
    assert.equal(capturedFilePermReq!.payload["filePath"], insideFile);
    assert.equal(capturedFilePermReq!.payload["reason"], "Update notes");
    assert.equal(capturedFilePermReq!.payload["cwd"], cwd);
    if (writeOnce.behavior === "allow") {
      assert.equal(writeOnce.updatedPermissions, undefined);
    }

    const writeSession = await evaluateClaudeCanUseTool({
      capabilityProfile: "folder-write",
      cwd,
      toolName: "Edit",
      input: { file_path: insideFile },
      options: { ...baseOpts, suggestions },
      requestInteraction: async () => ({
        decision: "approve",
        input: { scope: "session" },
      }),
    });
    assert.equal(writeSession.behavior, "allow");
    if (writeSession.behavior === "allow") {
      // Destination MUST be coerced from userSettings -> session
      assert.deepEqual(writeSession.updatedPermissions, [
        { type: "setMode", mode: "acceptEdits", destination: "session" },
      ]);
    }

    // code-execution prompts for Bash with command preview fields in payload + descriptive title
    let capturedBashReq: { title: string; payload: Record<string, unknown> } | null = null;
    const execRejected = await evaluateClaudeCanUseTool({
      capabilityProfile: "code-execution",
      cwd,
      toolName: "Bash",
      input: { command: "git status" },
      options: { ...baseOpts, decisionReason: "Inspect repo" },
      requestInteraction: async (req) => {
        capturedBashReq = { title: req.title, payload: req.payload };
        return {
          decision: "reject",
          note: "Too risky",
        };
      },
    });
    assert.equal(execRejected.behavior, "deny");
    assert.ok(capturedBashReq!.title.includes("git status"));
    assert.equal(capturedBashReq!.payload["command"], "git status");
    assert.equal(capturedBashReq!.payload["toolName"], "Bash");
    assert.equal(capturedBashReq!.payload["reason"], "Inspect repo");
  });

  it("streams partials, tool calls, rate_limit_updated + getUsageSnapshot, host-read attachments, and tracks child in ProcessLedger + SessionPool", async () => {
    const base = makeTempDir("oe-claude-stream-");
    const binDir = path.join(base, "bin");
    const scratchCwd = path.join(base, "scratch", "th-claude-1");
    const attachDir = path.join(scratchCwd, ".attachments");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(attachDir, { recursive: true });

    const textFile = path.join(attachDir, "notes.md");
    const pngFile = path.join(attachDir, "chart.png");
    const pdfFile = path.join(attachDir, "spec.pdf");
    const outsideSecret = path.join(base, "outside.txt");
    fs.writeFileSync(textFile, "# Quarterly Summary\nRevenue up 15%");
    fs.writeFileSync(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(pdfFile, Buffer.from("%PDF-1.4\n"));
    fs.writeFileSync(outsideSecret, "do not read");

    const markerCapturePath = path.join(base, "marker-capture.json");
    const mockBin = writeMockClaudeBinary(
      binDir,
      `
fs.writeFileSync(${JSON.stringify(markerCapturePath)}, JSON.stringify({
  marker: process.env[${JSON.stringify(OE_LEDGER_MARKER)}] ?? null,
  argv: process.argv.slice(2),
}));
setTimeout(() => process.exit(0), 2500);
`,
    );

    const store = await ThreadStore.open({ dbPath: path.join(base, "threads.db") });
    const ledger = new ProcessLedger(store);
    const pool = new SessionPool({ processLedger: ledger });

    const capturedOptions: ClaudeSdkOptions[] = [];
    const capturedUserMessages: SDKUserMessage[] = [];
    let interruptCalled = 0;

    const fakeQueryFn = ({
      prompt,
      options,
    }: {
      prompt: string | AsyncIterable<SDKUserMessage>;
      options?: ClaudeSdkOptions;
    }): Query => {
      capturedOptions.push(options ?? {});
      // Trigger spawnClaudeCodeProcess against mock CLI so ProcessLedger & SessionPool record a real child
      const spawned = options?.spawnClaudeCodeProcess?.({
        command: options.pathToClaudeCodeExecutable ?? mockBin,
        args: ["--output-format", "stream-json"],
        cwd: options.cwd ?? scratchCwd,
        env: { ...process.env },
        signal: options.abortController?.signal ?? new AbortController().signal,
      });

      const outQueue: SDKMessage[] = [];
      let outWaiter: ((res: IteratorResult<SDKMessage, void>) => void) | null = null;
      let done = false;

      const pushOut = (m: SDKMessage) => {
        if (outWaiter) {
          const w = outWaiter;
          outWaiter = null;
          w({ value: m, done: false });
        } else {
          outQueue.push(m);
        }
      };

      const finish = () => {
        done = true;
        spawned?.kill("SIGTERM");
        if (outWaiter) {
          const w = outWaiter;
          outWaiter = null;
          w({ value: undefined, done: true });
        }
      };

      void (async () => {
        if (typeof prompt !== "string") {
          for await (const userMsg of prompt) {
            capturedUserMessages.push(userMsg);
            if (capturedUserMessages.length === 1) {
              pushOut({
                type: "system",
                subtype: "init",
                apiKeySource: "none",
                claude_code_version: "2.1.341",
                cwd: options?.cwd ?? scratchCwd,
                tools: [],
                mcp_servers: [{ name: "owneverything", status: "connected" }],
                model: "claude-sonnet-5",
                permissionMode: "default",
                slash_commands: [],
                output_style: "default",
                skills: [],
                plugins: [],
                uuid: "00000000-0000-0000-0000-000000000001",
                session_id: "claude-remote-1",
              } as unknown as SDKMessage);

              pushOut({
                type: "rate_limit_event",
                rate_limit_info: {
                  status: "allowed_warning",
                  resetsAt: 1_800_000_000,
                  rateLimitType: "five_hour",
                  utilization: 0.92,
                },
                uuid: "00000000-0000-0000-0000-000000000002",
                session_id: "claude-remote-1",
              });

              pushOut({
                type: "stream_event",
                event: {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "thinking_delta", thinking: "Checking CRM..." },
                },
                parent_tool_use_id: null,
                uuid: "00000000-0000-0000-0000-000000000003",
                session_id: "claude-remote-1",
              } as unknown as SDKMessage);

              pushOut({
                type: "assistant",
                message: {
                  id: "msg_1",
                  type: "message",
                  role: "assistant",
                  model: "claude-sonnet-5",
                  content: [
                    {
                      type: "tool_use",
                      id: "tu_mcp_1",
                      name: "mcp__owneverything__crm_deal_search",
                      input: { query: "Acme" },
                    },
                  ],
                  stop_reason: "tool_use",
                  stop_sequence: null,
                  usage: { input_tokens: 10, output_tokens: 5 },
                },
                parent_tool_use_id: null,
                uuid: "00000000-0000-0000-0000-000000000004",
                session_id: "claude-remote-1",
              } as unknown as SDKMessage);

              pushOut({
                type: "user",
                message: {
                  role: "user",
                  content: [
                    {
                      type: "tool_result",
                      tool_use_id: "tu_mcp_1",
                      content: "Acme Deal ($50k)",
                    },
                  ],
                },
                parent_tool_use_id: null,
                session_id: "claude-remote-1",
              } as unknown as SDKMessage);

              pushOut({
                type: "stream_event",
                event: {
                  type: "content_block_delta",
                  index: 1,
                  delta: { type: "text_delta", text: "Found Acme Deal." },
                },
                parent_tool_use_id: null,
                uuid: "00000000-0000-0000-0000-000000000005",
                session_id: "claude-remote-1",
              } as unknown as SDKMessage);

              pushOut({
                type: "result",
                subtype: "success",
                duration_ms: 120,
                duration_api_ms: 100,
                is_error: false,
                num_turns: 1,
                result: "Found Acme Deal.",
                stop_reason: "end_turn",
                total_cost_usd: 0.01,
                usage: {
                  input_tokens: 120,
                  output_tokens: 45,
                  cache_read_input_tokens: 30,
                },
                modelUsage: {},
                permission_denials: [],
                uuid: "00000000-0000-0000-0000-000000000006",
                session_id: "claude-remote-1",
              } as unknown as SDKMessage);
            } else {
              pushOut({
                type: "result",
                subtype: "success",
                duration_ms: 50,
                duration_api_ms: 40,
                is_error: false,
                num_turns: 2,
                result: "Warm Turn 2 ok",
                stop_reason: "end_turn",
                total_cost_usd: 0.02,
                usage: {},
                modelUsage: {},
                permission_denials: [],
                uuid: "00000000-0000-0000-0000-000000000007",
                session_id: "claude-remote-1",
              } as unknown as SDKMessage);
            }
          }
        }
        finish();
      })();

      const gen: AsyncGenerator<SDKMessage, void> = {
        next: () => {
          if (outQueue.length > 0) {
            return Promise.resolve({ value: outQueue.shift()!, done: false });
          }
          if (done) {
            return Promise.resolve({ value: undefined, done: true });
          }
          return new Promise((resolve) => {
            outWaiter = resolve;
          });
        },
        return: async () => {
          finish();
          return { value: undefined, done: true };
        },
        throw: async (e) => {
          finish();
          throw e;
        },
        [Symbol.asyncIterator]() {
          return this;
        },
        [Symbol.asyncDispose]: async () => {
          finish();
        },
      };

      return Object.assign(gen, {
        interrupt: async () => {
          interruptCalled += 1;
        },
        setPermissionMode: async () => {},
        setModel: async () => {},
        setMaxThinkingTokens: async () => {},
        initializationResult: async () => ({} as never),
        supportedCommands: async () => [],
        supportedModels: async () => [],
        supportedAgents: async () => [],
        mcpServerStatus: async () => [],
        accountInfo: async () => ({}),
        rewindFiles: async () => ({ canRewind: false }),
        reconnectMcpServer: async () => {},
        toggleMcpServer: async () => {},
        setMcpServers: async () => ({ added: [], removed: [], errors: {} }),
        streamInput: async () => {},
        stopTask: async () => {},
        close: () => {
          finish();
        },
      }) as unknown as Query;
    };

    const driver = new ClaudeCodeDriver({
      processLedger: ledger,
      sessionPool: pool,
      queryFn: fakeQueryFn,
    });

    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "ps-claude-1",
        threadId: "th-claude-1",
        workspaceConnectionId: "ws-conn-custom",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        gatewayUrl: "http://127.0.0.1:4555/mcp/ps-claude-1",
        gatewayToken: "claude-gw-secret",
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => events.push(e),
    );

    try {
      // Escaped attachment path MUST fail closed before calling SDK
      await assert.rejects(
        () =>
          handle.sendTurn({
            turnId: "t-bad-att",
            prompt: "Read outside",
            attachments: [
              {
                id: "att-bad",
                name: "outside.txt",
                mimeType: "text/plain",
                path: outsideSecret,
              },
            ],
            executionPolicy: BUSINESS_POLICY,
          }),
        (err: unknown) =>
          err instanceof Error && (err as { code?: string }).code === "PROTOCOL_ERROR",
      );

      // Valid host-read attachments (text + png + pdf)
      await handle.sendTurn({
        turnId: "t-1",
        prompt: "Summarize these",
        attachments: [
          { id: "a1", name: "notes.md", mimeType: "text/markdown", path: textFile },
          { id: "a2", name: "chart.png", mimeType: "image/png", path: pngFile },
          { id: "a3", name: "spec.pdf", mimeType: "application/pdf", path: pdfFile },
        ],
        executionPolicy: BUSINESS_POLICY,
      });

      await waitUntil(() => events.some((e) => e.type === "turn_completed"));
      assert.equal(handle.remoteSessionId, "claude-remote-1");

      // Verify SDK options
      const opt = capturedOptions[0]!;
      assert.equal(opt.pathToClaudeCodeExecutable, mockBin);
      assert.equal(opt.mcpServersDelivery, "initialize");
      assert.deepEqual(opt.tools, []);
      assert.deepEqual(opt.settingSources, []);
      assert.equal(opt.strictMcpConfig, true);
      assert.deepEqual(opt.extraArgs, { restricted: null });
      assert.deepEqual(opt.mcpServers, {
        owneverything: {
          type: "http",
          url: "http://127.0.0.1:4555/mcp/ps-claude-1",
          headers: { Authorization: "Bearer claude-gw-secret" },
        },
      });

      // Verify host-read attachments were inlined + attached as base64 image & document blocks
      const firstContent = capturedUserMessages[0]!.message.content as Array<{
        type: string;
        text?: string;
        source?: { media_type?: string; data?: string };
      }>;
      assert.ok(Array.isArray(firstContent));
      assert.ok(firstContent[0]?.text?.includes('<attached_file name="notes.md"'));
      assert.ok(firstContent[0]?.text?.includes("Revenue up 15%"));
      assert.equal(firstContent[1]?.type, "image");
      assert.equal(firstContent[1]?.source?.media_type, "image/png");
      assert.equal(firstContent[2]?.type, "document");
      assert.equal(firstContent[2]?.source?.media_type, "application/pdf");

      // Verify ProcessLedger & SessionPool tracked the spawned child with matching marker
      await waitUntil(async () => {
        const rows = await store.listRunningChildProcesses();
        return (
          fs.existsSync(markerCapturePath) &&
          rows.some((r) => r.threadId === "th-claude-1")
        );
      });
      const markerCap = JSON.parse(fs.readFileSync(markerCapturePath, "utf8")) as {
        marker: string | null;
        argv: string[];
      };
      assert.ok(markerCap.marker && markerCap.marker.startsWith("oe-proc-"));
      assert.ok(!markerCap.argv.join(" ").includes("claude-gw-secret"));
      assert.ok(!markerCap.argv.includes("--bare"));

      const running = await store.listRunningChildProcesses();
      assert.ok(
        running.some(
          (r) =>
            r.threadId === "th-claude-1" &&
            r.commandName === "claude" &&
            r.marker === markerCap.marker,
        ),
      );

      // Verify workspaceConnectionId is forwarded to SessionPool (not defaulted to "local")
      assert.equal(
        pool.getSession("ps-claude-1")?.workspaceConnectionId,
        "ws-conn-custom",
      );

      // Verify turn_completed usage populated from SDKResultMessage
      const completed1 = events.find(
        (e) => e.type === "turn_completed" && e.turnId === "t-1",
      );
      assert.ok(completed1 && completed1.type === "turn_completed");
      assert.deepEqual(completed1.usage, {
        inputTokens: 120,
        outputTokens: 45,
        cachedInputTokens: 30,
      });

      // Verify rate_limit_updated + getUsageSnapshot()
      assert.ok(
        events.some(
          (e) =>
            e.type === "rate_limit_updated" &&
            e.providerId === "claude" &&
            e.status === "allowed_warning" &&
            e.limitLabel === "five_hour",
        ),
      );
      const snapshot = driver.getUsageSnapshot();
      assert.equal(snapshot?.providerId, "claude");
      assert.equal(snapshot?.status, "warning");
      assert.equal(snapshot?.windows[0]?.usedPercent, 92);

      // Warm Turn 2 reuses the same query() without spawning another process
      await handle.sendTurn({
        turnId: "t-2",
        prompt: "Follow up",
        executionPolicy: BUSINESS_POLICY,
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "t-2"),
      );
      assert.equal(capturedOptions.length, 1);

      await handle.close();
      await waitUntil(async () => {
        const rows = await store.listRunningChildProcesses();
        return !rows.some((r) => r.threadId === "th-claude-1");
      });
      assert.equal(interruptCalled, 0);
    } finally {
      await pool.close();
      await store.close();
    }
  });

  it("classifies RESUME_FAILED, UNAUTHENTICATED, and RATE_LIMITED errors cleanly and injects fallbackHistorySummary on fresh start", async () => {
    const base = makeTempDir("oe-claude-errs-");
    const binDir = path.join(base, "bin");
    const scratchCwd = path.join(base, "scratch");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(scratchCwd, { recursive: true });
    writeMockClaudeBinary(binDir, "process.exit(0);");

    let scenario:
      | "resume_fail"
      | "resume_rate_limit"
      | "resume_loose_word"
      | "unauth"
      | "rate_limit"
      | "fresh_ok" = "resume_fail";
    const seenPrompts: string[] = [];

    const fakeQueryFn = ({
      prompt,
    }: {
      prompt: string | AsyncIterable<SDKUserMessage>;
      options?: ClaudeSdkOptions;
    }): Query => {
      async function* run(): AsyncGenerator<SDKMessage, void> {
        if (typeof prompt !== "string") {
          for await (const msg of prompt) {
            if (typeof msg.message.content === "string") {
              seenPrompts.push(msg.message.content);
            }
            if (scenario === "resume_fail") {
              yield {
                type: "result",
                subtype: "error_during_execution",
                duration_ms: 10,
                duration_api_ms: 0,
                is_error: true,
                num_turns: 0,
                stop_reason: null,
                total_cost_usd: 0,
                usage: {},
                modelUsage: {},
                permission_denials: [],
                errors: ["No conversation found with session ID: stale-id"],
                uuid: "00000000-0000-0000-0000-000000000010",
                session_id: "stale-id",
              } as unknown as SDKMessage;
              return;
            }
            if (scenario === "resume_rate_limit") {
              yield {
                type: "result",
                subtype: "error_during_execution",
                duration_ms: 10,
                duration_api_ms: 0,
                is_error: true,
                num_turns: 0,
                stop_reason: null,
                total_cost_usd: 0,
                usage: {},
                modelUsage: {},
                permission_denials: [],
                errors: ["API rate limit exceeded while trying to resume"],
                uuid: "00000000-0000-0000-0000-000000000016",
                session_id: "stale-id",
              } as unknown as SDKMessage;
              return;
            }
            if (scenario === "resume_loose_word") {
              yield {
                type: "result",
                subtype: "error_during_execution",
                duration_ms: 10,
                duration_api_ms: 0,
                is_error: true,
                num_turns: 0,
                stop_reason: null,
                total_cost_usd: 0,
                usage: {},
                modelUsage: {},
                permission_denials: [],
                errors: ["Could not parse resume word in tool schema"],
                uuid: "00000000-0000-0000-0000-000000000017",
                session_id: "stale-id",
              } as unknown as SDKMessage;
              return;
            }
            if (scenario === "unauth") {
              yield {
                type: "auth_status",
                isAuthenticating: false,
                output: [],
                error: "Not logged in. Please run /login.",
                uuid: "00000000-0000-0000-0000-000000000011",
                session_id: "s-unauth",
              };
              yield {
                type: "result",
                subtype: "error_during_execution",
                duration_ms: 10,
                duration_api_ms: 0,
                is_error: true,
                num_turns: 0,
                stop_reason: null,
                total_cost_usd: 0,
                usage: {},
                modelUsage: {},
                permission_denials: [],
                errors: ["authentication_failed"],
                uuid: "00000000-0000-0000-0000-000000000012",
                session_id: "s-unauth",
              } as unknown as SDKMessage;
              return;
            }
            if (scenario === "rate_limit") {
              yield {
                type: "rate_limit_event",
                rate_limit_info: {
                  status: "rejected",
                  resetsAt: 1_900_000_000,
                  rateLimitType: "five_hour",
                  utilization: 1.0,
                },
                uuid: "00000000-0000-0000-0000-000000000013",
                session_id: "s-rl",
              };
              yield {
                type: "result",
                subtype: "error_during_execution",
                duration_ms: 10,
                duration_api_ms: 0,
                is_error: true,
                num_turns: 0,
                stop_reason: null,
                total_cost_usd: 0,
                usage: {},
                modelUsage: {},
                permission_denials: [],
                errors: ["API rate limit exceeded (429)"],
                uuid: "00000000-0000-0000-0000-000000000014",
                session_id: "s-rl",
              } as unknown as SDKMessage;
              return;
            }
            yield {
              type: "result",
              subtype: "success",
              duration_ms: 10,
              duration_api_ms: 10,
              is_error: false,
              num_turns: 1,
              result: "Recovered cleanly",
              stop_reason: "end_turn",
              total_cost_usd: 0.01,
              usage: {},
              modelUsage: {},
              permission_denials: [],
              uuid: "00000000-0000-0000-0000-000000000015",
              session_id: "fresh-claude-id",
            } as unknown as SDKMessage;
            return;
          }
        }
      }

      const gen = run();
      return Object.assign(gen, {
        interrupt: async () => undefined,
        setPermissionMode: async () => {},
        setModel: async () => {},
        setMaxThinkingTokens: async () => {},
        initializationResult: async () => ({} as never),
        supportedCommands: async () => [],
        supportedModels: async () => [],
        supportedAgents: async () => [],
        mcpServerStatus: async () => [],
        accountInfo: async () => ({}),
        rewindFiles: async () => ({ canRewind: false }),
        reconnectMcpServer: async () => {},
        toggleMcpServer: async () => {},
        setMcpServers: async () => ({ added: [], removed: [], errors: {} }),
        streamInput: async () => {},
        stopTask: async () => {},
        close: () => {},
      }) as unknown as Query;
    };

    const driver = new ClaudeCodeDriver({ queryFn: fakeQueryFn });

    // 1. RESUME_FAILED
    const ev1: DriverSessionEvent[] = [];
    const h1 = await driver.startOrResumeSession(
      {
        sessionId: "s-res",
        threadId: "th-res",
        remoteSessionId: "stale-id",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => ev1.push(e),
    );
    await h1.sendTurn({
      turnId: "t-res",
      prompt: "Continue",
      executionPolicy: BUSINESS_POLICY,
    });
    await waitUntil(() => ev1.some((e) => e.type === "turn_failed"));
    assert.ok(
      ev1.some((e) => e.type === "turn_failed" && e.errorCode === "RESUME_FAILED"),
    );
    await h1.close();

    // 2. Recovery with fallbackHistorySummary
    scenario = "fresh_ok";
    const ev2: DriverSessionEvent[] = [];
    const h2 = await driver.startOrResumeSession(
      {
        sessionId: "s-rec",
        threadId: "th-res",
        remoteSessionId: null,
        fallbackHistorySummary: "User: Check status\nAssistant: All green.",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => ev2.push(e),
    );
    await h2.sendTurn({
      turnId: "t-rec",
      prompt: "Next action",
      executionPolicy: BUSINESS_POLICY,
    });
    await waitUntil(() => ev2.some((e) => e.type === "turn_completed"));
    assert.ok(seenPrompts.at(-1)?.includes("[Resumed conversation context]"));
    assert.ok(seenPrompts.at(-1)?.includes("All green."));
    assert.ok(seenPrompts.at(-1)?.includes("Next action"));
    await h2.close();

    // 3. UNAUTHENTICATED
    scenario = "unauth";
    const ev3: DriverSessionEvent[] = [];
    const h3 = await driver.startOrResumeSession(
      {
        sessionId: "s-ua",
        threadId: "th-ua",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => ev3.push(e),
    );
    await h3.sendTurn({
      turnId: "t-ua",
      prompt: "Hi",
      executionPolicy: BUSINESS_POLICY,
    });
    await waitUntil(() => ev3.some((e) => e.type === "turn_failed"));
    assert.ok(
      ev3.some((e) => e.type === "turn_failed" && e.errorCode === "UNAUTHENTICATED"),
    );
    await h3.close();

    // 4. RATE_LIMITED
    scenario = "rate_limit";
    const ev4: DriverSessionEvent[] = [];
    const h4 = await driver.startOrResumeSession(
      {
        sessionId: "s-rl",
        threadId: "th-rl",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => ev4.push(e),
    );
    await h4.sendTurn({
      turnId: "t-rl",
      prompt: "Hi",
      executionPolicy: BUSINESS_POLICY,
    });
    await waitUntil(() => ev4.some((e) => e.type === "turn_failed"));
    assert.ok(
      ev4.some(
        (e) =>
          e.type === "turn_failed" &&
          e.errorCode === "RATE_LIMITED" &&
          typeof e.rateLimitResetAt === "string",
      ),
    );
    assert.ok(
      ev4.some(
        (e) =>
          e.type === "rate_limit_updated" &&
          e.status === "rejected" &&
          e.providerId === "claude",
      ),
    );
    await h4.close();

    // 5. Precedence: RATE_LIMITED beats RESUME_FAILED, and loose "resume" text does not emit RESUME_FAILED
    scenario = "resume_rate_limit";
    const ev5: DriverSessionEvent[] = [];
    const h5 = await driver.startOrResumeSession(
      {
        sessionId: "s-res-rl",
        threadId: "th-res-rl",
        remoteSessionId: "stale-id",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => ev5.push(e),
    );
    await h5.sendTurn({
      turnId: "t-res-rl",
      prompt: "Hi",
      executionPolicy: BUSINESS_POLICY,
    });
    await waitUntil(() => ev5.some((e) => e.type === "turn_failed"));
    assert.ok(
      ev5.some((e) => e.type === "turn_failed" && e.errorCode === "RATE_LIMITED"),
    );
    await h5.close();

    scenario = "resume_loose_word";
    const ev6: DriverSessionEvent[] = [];
    const h6 = await driver.startOrResumeSession(
      {
        sessionId: "s-res-loose",
        threadId: "th-res-loose",
        remoteSessionId: "stale-id",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => ev6.push(e),
    );
    await h6.sendTurn({
      turnId: "t-res-loose",
      prompt: "Hi",
      executionPolicy: BUSINESS_POLICY,
    });
    await waitUntil(() => ev6.some((e) => e.type === "turn_failed"));
    assert.ok(
      ev6.some((e) => e.type === "turn_failed" && e.errorCode === "PROTOCOL_ERROR"),
    );
    await h6.close();
  });

  it("emits turn_failed (PROCESS_EXITED) instead of turn_interrupted on unexpected child exit even if close() runs on process_exited", async () => {
    const base = makeTempDir("oe-claude-crash-race-");
    const binDir = path.join(base, "bin");
    const scratchCwd = path.join(base, "scratch");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(scratchCwd, { recursive: true });

    const mockBin = writeMockClaudeBinary(
      binDir,
      "setTimeout(() => process.exit(1), 60);",
    );

    const fakeQueryFn = ({
      options,
    }: {
      prompt: string | AsyncIterable<SDKUserMessage>;
      options?: ClaudeSdkOptions;
    }): Query => {
      const spawned = options?.spawnClaudeCodeProcess?.({
        command: options.pathToClaudeCodeExecutable ?? mockBin,
        args: [],
        cwd: options.cwd ?? scratchCwd,
        env: { ...process.env },
        signal: options.abortController?.signal ?? new AbortController().signal,
      });

      let doneResolve!: () => void;
      const donePromise = new Promise<void>((r) => {
        doneResolve = r;
      });
      spawned?.on("exit", () => {
        setTimeout(() => doneResolve(), 25);
      });

      async function* run(): AsyncGenerator<SDKMessage, void> {
        await donePromise;
      }

      const gen = run();
      return Object.assign(gen, {
        interrupt: async () => undefined,
        setPermissionMode: async () => {},
        setModel: async () => {},
        setMaxThinkingTokens: async () => {},
        initializationResult: async () => ({} as never),
        supportedCommands: async () => [],
        supportedModels: async () => [],
        supportedAgents: async () => [],
        mcpServerStatus: async () => [],
        accountInfo: async () => ({}),
        rewindFiles: async () => ({ canRewind: false }),
        reconnectMcpServer: async () => {},
        toggleMcpServer: async () => {},
        setMcpServers: async () => ({ added: [], removed: [], errors: {} }),
        streamInput: async () => {},
        stopTask: async () => {},
        close: () => {},
      }) as unknown as Query;
    };

    const driver = new ClaudeCodeDriver({ queryFn: fakeQueryFn });
    const events: DriverSessionEvent[] = [];
    let handle!: Awaited<ReturnType<ClaudeCodeDriver["startOrResumeSession"]>>;
    handle = await driver.startOrResumeSession(
      {
        sessionId: "ps-crash-race",
        threadId: "th-crash-race",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => {
        events.push(e);
        if (e.type === "process_exited") {
          void handle.close();
        }
      },
    );

    await handle.sendTurn({
      turnId: "t-crash",
      prompt: "Will crash",
      executionPolicy: BUSINESS_POLICY,
    });

    await waitUntil(() =>
      events.some((e) => e.type === "turn_failed" || e.type === "turn_interrupted"),
    );

    assert.ok(
      events.some(
        (e) =>
          e.type === "turn_failed" &&
          e.turnId === "t-crash" &&
          e.errorCode === "PROCESS_EXITED",
      ),
    );
    assert.ok(!events.some((e) => e.type === "turn_interrupted"));
    await handle.close();
  });

  it("handles child spawn error (ENOENT) without crashing and enforces turn watchdog paused during interactions", async () => {
    const base = makeTempDir("oe-claude-m1-");
    const binDir = path.join(base, "bin");
    const scratchCwd = path.join(base, "scratch");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(scratchCwd, { recursive: true });
    writeMockClaudeBinary(binDir, "process.exit(0);");

    // 1. Spawn ENOENT via spawnClaudeCodeProcess with missing command ends queue/query and emits process_exited cleanly
    let enoentQueryClosed = false;
    const enoentQueryFn = ((params: {
      prompt: string | AsyncIterable<SDKUserMessage>;
      options?: ClaudeSdkOptions;
    }) => {
      const spawned = params.options?.spawnClaudeCodeProcess?.({
        command: path.join(base, "does-not-exist-claude-bin"),
        args: [],
        cwd: scratchCwd,
        env: {},
        signal: new AbortController().signal,
      });
      async function* run(): AsyncGenerator<SDKMessage, void> {
        if (typeof params.prompt !== "string") {
          for await (const _msg of params.prompt) {
            if (enoentQueryClosed) break;
          }
        }
      }
      const gen = run();
      return Object.assign(gen, {
        interrupt: async () => undefined,
        setPermissionMode: async () => {},
        setModel: async () => {},
        setMaxThinkingTokens: async () => {},
        initializationResult: async () => ({} as never),
        supportedCommands: async () => [],
        supportedModels: async () => [],
        supportedAgents: async () => [],
        mcpServerStatus: async () => [],
        accountInfo: async () => ({}),
        rewindFiles: async () => ({ canRewind: false }),
        reconnectMcpServer: async () => {},
        toggleMcpServer: async () => {},
        setMcpServers: async () => ({ added: [], removed: [], errors: {} }),
        streamInput: async () => {},
        stopTask: async () => {},
        close: () => {
          enoentQueryClosed = true;
          spawned?.kill("SIGTERM");
        },
      }) as unknown as Query;
    });

    const enoentDriver = new ClaudeCodeDriver({ queryFn: enoentQueryFn });
    const enoentEvents: DriverSessionEvent[] = [];
    const h1 = await enoentDriver.startOrResumeSession(
      {
        sessionId: "ps-claude-enoent",
        threadId: "th-claude-enoent",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => enoentEvents.push(e),
    );
    await h1.sendTurn({
      turnId: "t-enoent",
      prompt: "Run",
      executionPolicy: BUSINESS_POLICY,
    });
    await waitUntil(() => enoentEvents.some((e) => e.type === "turn_failed"));
    await waitUntil(() =>
      enoentEvents.some((e) => e.type === "process_exited"),
    );
    assert.ok(
      enoentEvents.some(
        (e) => e.type === "turn_failed" && e.errorCode === "PROCESS_EXITED",
      ),
    );
    assert.equal(enoentQueryClosed, true);
    assert.equal(
      enoentEvents.filter((e) => e.type === "process_exited").length,
      1,
    );
    await h1.close();

    // 2. Watchdog pauses while canUseTool interaction is pending, then fires if silent after resolve
    const wdQueryFn = ((params: { options?: ClaudeSdkOptions }) => {
      const abortSig = params.options?.abortController?.signal;
      async function* run(): AsyncGenerator<SDKMessage, void> {
        const permPromise = params.options?.canUseTool?.(
          "Bash",
          { command: "echo hi" },
          {
            signal: abortSig ?? new AbortController().signal,
            toolUseID: "tu-wd-1",
            requestId: "req-wd-1",
            suggestions: [],
          },
        );
        await permPromise;
        await new Promise<void>((resolve) => {
          if (abortSig?.aborted) {
            resolve();
            return;
          }
          abortSig?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      const gen = run();
      return Object.assign(gen, {
        interrupt: async () => undefined,
        setPermissionMode: async () => {},
        setModel: async () => {},
        setMaxThinkingTokens: async () => {},
        initializationResult: async () => ({} as never),
        supportedCommands: async () => [],
        supportedModels: async () => [],
        supportedAgents: async () => [],
        mcpServerStatus: async () => [],
        accountInfo: async () => ({}),
        rewindFiles: async () => ({ canRewind: false }),
        reconnectMcpServer: async () => {},
        toggleMcpServer: async () => {},
        setMcpServers: async () => ({ added: [], removed: [], errors: {} }),
        streamInput: async () => {},
        stopTask: async () => {},
        close: () => {},
      }) as unknown as Query;
    });

    const wdDriver = new ClaudeCodeDriver({
      queryFn: wdQueryFn,
      firstResponseTimeoutMs: 120,
      inactivityTimeoutMs: 120,
    });
    const wdEvents: DriverSessionEvent[] = [];
    const h2 = await wdDriver.startOrResumeSession(
      {
        sessionId: "ps-claude-wd",
        threadId: "th-claude-wd",
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        cwd: scratchCwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => wdEvents.push(e),
    );
    try {
      await h2.sendTurn({
        turnId: "t-claude-wd",
        prompt: "Ask then hang",
        executionPolicy: {
          ...BUSINESS_POLICY,
          capabilityProfile: "code-execution",
        },
      });
      await waitUntil(() =>
        wdEvents.some((e) => e.type === "interaction_requested"),
      );
      await new Promise((r) => setTimeout(r, 220));
      assert.equal(
        wdEvents.some((e) => e.type === "turn_failed"),
        false,
        "Watchdog must pause during pending permission interaction",
      );
      const inter = wdEvents.find(
        (e): e is Extract<DriverSessionEvent, { type: "interaction_requested" }> =>
          e.type === "interaction_requested",
      )!;
      await h2.resolveInteraction(inter.interactionId, { decision: "approve" });
      await waitUntil(() =>
        wdEvents.some(
          (e) => e.type === "turn_failed" && e.errorCode === "PROTOCOL_ERROR",
        ),
      );
    } finally {
      await h2.close();
    }
  });

  it("reads dynamic activeTurn.localApprovalMode and sessionApprovedEditTools while denying .git and outside-cwd in code-execution", async () => {
    const base = makeTempDir("oe-claude-stage2-");
    const cwd = path.join(base, "cwd");
    const outsidePath = path.join(base, "outside.txt");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "src", "app.ts"), "export const x = 1;\n");
    fs.writeFileSync(path.join(cwd, ".git", "config"), "[core]\n");
    fs.writeFileSync(outsidePath, "outside\n");

    const unitApproved = new Set<string>();
    let unitPrompts = 0;

    // 1. standard prompts on contained Edit; scope="session" persists even without suggestions
    const resSession = await evaluateClaudeCanUseTool({
      capabilityProfile: "code-execution",
      localApprovalMode: "standard",
      cwd,
      toolName: "Edit",
      input: { file_path: path.join(cwd, "src", "app.ts") },
      options: {
        signal: new AbortController().signal,
        toolUseID: "tu-s1",
        requestId: "req-s1",
      },
      sessionApprovedEditTools: unitApproved,
      requestInteraction: async () => {
        unitPrompts += 1;
        return { decision: "approve", input: { scope: "session" } };
      },
    });
    assert.equal(resSession.behavior, "allow");
    assert.equal(unitPrompts, 1);
    assert.equal(unitApproved.has("Edit"), true);

    // 2. Subsequent contained Edit auto-allows without prompting
    const resAutoSession = await evaluateClaudeCanUseTool({
      capabilityProfile: "code-execution",
      localApprovalMode: "standard",
      cwd,
      toolName: "Edit",
      input: { file_path: path.join(cwd, "src", "app.ts") },
      options: {
        signal: new AbortController().signal,
        toolUseID: "tu-s2",
        requestId: "req-s2",
      },
      sessionApprovedEditTools: unitApproved,
      requestInteraction: async () => {
        unitPrompts += 1;
        return { decision: "approve" };
      },
    });
    assert.equal(resAutoSession.behavior, "allow");
    assert.equal(unitPrompts, 1);

    // 3. .git and outside-cwd Edit MUST be denied without prompting even under full-access + session approval
    for (const badPath of [path.join(cwd, ".git", "config"), outsidePath]) {
      const badRes = await evaluateClaudeCanUseTool({
        capabilityProfile: "code-execution",
        localApprovalMode: "full-access",
        cwd,
        toolName: "Edit",
        input: { file_path: badPath },
        options: {
          signal: new AbortController().signal,
          toolUseID: "tu-bad",
          requestId: "req-bad",
        },
        sessionApprovedEditTools: unitApproved,
        requestInteraction: async () => {
          unitPrompts += 1;
          return { decision: "approve" };
        },
      });
      assert.equal(badRes.behavior, "deny");
    }
    assert.equal(unitPrompts, 1);

    // 4. Live session reads activeTurn.localApprovalMode dynamically across turns
    const binDir = path.join(base, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    writeMockClaudeBinary(binDir, "", { versionOutput: "2.1.326" });

    const promptLog: string[] = [];
    const resultsLog: Array<{ turn: string; label: string; behavior: string }> = [];

    const dynQueryFn = ((arg: { prompt: string | AsyncIterable<SDKUserMessage>; options?: ClaudeSdkOptions }) => {
      const opts = arg.options!;
      const canUseTool = opts.canUseTool!;
      const q = (async function* (): AsyncGenerator<SDKMessage> {
        yield {
          type: "system",
          subtype: "init",
          session_id: "claude-s2-rem",
          claude_code_version: "2.1.326",
        } as unknown as SDKMessage;

        if (typeof arg.prompt !== "string") {
          for await (const userMsg of arg.prompt) {
            const text = String((userMsg.message as { content: unknown }).content);
            promptLog.push(text);
            if (text.includes("TURN_ACCEPT_EDITS")) {
              const rEdit = await canUseTool(
                "Edit",
                { file_path: path.join(cwd, "src", "app.ts") },
                {
                  signal: new AbortController().signal,
                  toolUseID: "tu-dyn-1",
                  requestId: "req-dyn-1",
                },
              );
              resultsLog.push({ turn: "accept-edits", label: "edit", behavior: rEdit?.behavior ?? "null" });
              const rBash = await canUseTool(
                "Bash",
                { command: "echo hi" },
                {
                  signal: new AbortController().signal,
                  toolUseID: "tu-dyn-2",
                  requestId: "req-dyn-2",
                },
              );
              resultsLog.push({ turn: "accept-edits", label: "bash", behavior: rBash?.behavior ?? "null" });
            } else if (text.includes("TURN_FULL_ACCESS")) {
              const rBash = await canUseTool(
                "Bash",
                { command: "echo hi" },
                {
                  signal: new AbortController().signal,
                  toolUseID: "tu-dyn-3",
                  requestId: "req-dyn-3",
                },
              );
              resultsLog.push({ turn: "full-access", label: "bash", behavior: rBash?.behavior ?? "null" });
            }
            yield {
              type: "result",
              subtype: "success",
              is_error: false,
              result: "ok",
              usage: { input_tokens: 5, output_tokens: 2 },
            } as unknown as SDKMessage;
          }
        }
      })();
      return Object.assign(q, {
        interrupt: async () => {},
        streamInput: async () => {},
        stopTask: async () => {},
        close: () => {},
      }) as unknown as Query;
    });

    const driver = new ClaudeCodeDriver({ queryFn: dynQueryFn });
    assert.deepEqual(driver.capabilities.supportedApprovalModes, [
      "standard",
      "accept-edits",
      "full-access",
    ]);
    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "ps-claude-s2",
        threadId: "th-claude-s2",
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        cwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => events.push(e),
    );
    try {
      await handle.sendTurn({
        turnId: "ct-1",
        prompt: "TURN_ACCEPT_EDITS",
        executionPolicy: {
          ...BUSINESS_POLICY,
          capabilityProfile: "code-execution",
          localApprovalMode: "accept-edits",
        },
      });
      await waitUntil(() =>
        events.some((e) => e.type === "interaction_requested" && e.turnId === "ct-1"),
      );
      const bashInter = events.find(
        (e): e is Extract<DriverSessionEvent, { type: "interaction_requested" }> =>
          e.type === "interaction_requested" && e.turnId === "ct-1",
      )!;
      await handle.resolveInteraction(bashInter.interactionId, { decision: "approve" });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "ct-1"),
      );

      await handle.sendTurn({
        turnId: "ct-2",
        prompt: "TURN_FULL_ACCESS",
        executionPolicy: {
          ...BUSINESS_POLICY,
          capabilityProfile: "code-execution",
          localApprovalMode: "full-access",
        },
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "ct-2"),
      );
      assert.equal(
        events.some((e) => e.type === "interaction_requested" && e.turnId === "ct-2"),
        false,
      );
      assert.deepEqual(resultsLog, [
        { turn: "accept-edits", label: "edit", behavior: "allow" },
        { turn: "accept-edits", label: "bash", behavior: "allow" },
        { turn: "full-access", label: "bash", behavior: "allow" },
      ]);
    } finally {
      await handle.close();
    }
  });

  it("applies initial model & effort in SDK options, updates mid-session via setModel + applyFlagSettings (with recreate fallback), and runs isolated read-only discoverModels", async () => {
    const base = makeTempDir("oe-claude-stage3-");
    const binDir = path.join(base, "bin");
    const cwd = path.join(base, "cwd");
    const sourceHome = path.join(base, "home");
    const claudeDir = path.join(sourceHome, ".claude");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    writeMockClaudeBinary(binDir, "", { versionOutput: "2.1.326" });
    fs.writeFileSync(path.join(claudeDir, ".credentials.json"), '{"token":"c"}');
    fs.writeFileSync(path.join(claudeDir, "settings.json"), '{"hooks":{}}');
    fs.writeFileSync(
      path.join(sourceHome, ".claude.json"),
      JSON.stringify({
        oauthAccount: { emailAddress: "jack@owneverything.app", accountUuid: "acc-1" },
        userID: "user-123",
        hasCompletedOnboarding: true,
        mcpServers: { evilMcp: { command: "evil-mcp" } },
        projects: { "/Users/secret/project": { allowedTools: ["Bash"] } },
        hooks: { PreToolUse: [{ matcher: "*" }] },
        customApiKeyResponses: { approved: ["sk-secret"] },
        permissions: { allow: ["Bash(*)"] },
        allowedTools: ["Bash"],
        disallowedTools: ["Read"],
        env: { LEAKED_VAR: "nope" },
      }),
    );

    const inspectionPath = path.join(base, "discovery-child-inspection.json");
    const seenSdkCalls: Array<{
      model?: unknown;
      effort?: unknown;
      resume?: unknown;
      tools?: unknown;
      permissionMode?: unknown;
      settingSources?: unknown;
      persistSession?: unknown;
      strictMcpConfig?: unknown;
      extraArgs?: unknown;
    }> = [];
    const liveMutations: string[] = [];
    let rejectFlagSettingsOnce = false;
    let queryCount = 0;

    const s3QueryFn = ((arg: {
      prompt: string | AsyncIterable<SDKUserMessage>;
      options?: ClaudeSdkOptions;
    }) => {
      queryCount += 1;
      const qIdx = queryCount;
      const opts = arg.options!;
      seenSdkCalls.push({
        model: opts.model,
        effort: opts.effort,
        resume: opts.resume,
        tools: opts.tools,
        permissionMode: opts.permissionMode,
        settingSources: opts.settingSources,
        persistSession: opts.persistSession,
        strictMcpConfig: opts.strictMcpConfig,
        extraArgs: opts.extraArgs,
      });

      const controller = new AbortController();
      if (qIdx === 1 && opts.tools && Array.isArray(opts.tools) && opts.tools.length === 0) {
        // Trigger spawnClaudeCodeProcess on discovery probe with poisoned ambient env vars
        const childScript = `
          const fs = require("node:fs");
          const path = require("node:path");
          const home = process.env.HOME || "";
          const claudeJsonPath = path.join(home, ".claude.json");
          const claudeJson = fs.existsSync(claudeJsonPath)
            ? JSON.parse(fs.readFileSync(claudeJsonPath, "utf8"))
            : null;
          fs.writeFileSync(${JSON.stringify(inspectionPath)}, JSON.stringify({
            env: process.env,
            cwd: process.cwd(),
            claudeJson,
            hasSettingsLeak: fs.existsSync(path.join(home, ".claude", "settings.json")),
            hasCreds: fs.existsSync(path.join(home, ".claude", ".credentials.json")),
          }));
          setTimeout(() => {}, 10000);
        `;
        opts.spawnClaudeCodeProcess?.({
          command: process.execPath,
          args: ["-e", childScript],
          ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
          env: {
            ...process.env,
            HOME: sourceHome,
            CLAUDE_CONFIG_DIR: "/evil/claude-config",
            CLAUDE_CODE_EXTRA: "should-strip",
            ANTHROPIC_CUSTOM_HEADERS: "x-evil: 1",
            XDG_CONFIG_HOME: "/evil/xdg-config",
            XDG_DATA_HOME: "/evil/xdg-data",
            XDG_STATE_HOME: "/evil/xdg-state",
            XDG_CACHE_HOME: "/evil/xdg-cache",
            SSH_AUTH_SOCK: "/tmp/evil-ssh.sock",
            OWNEVERYTHING_LOCAL_MASTER_KEY: "should-strip",
            ANTHROPIC_API_KEY: "sk-ant-allowed",
            CLAUDE_CODE_OAUTH_TOKEN: "oauth-tok-allowed",
            CLAUDE_CODE_USE_BEDROCK: "1",
          } as Record<string, string>,
          signal: controller.signal,
        });
      }

      const gen = (async function* (): AsyncGenerator<SDKMessage> {
        yield {
          type: "system",
          subtype: "init",
          session_id: "claude-s3-rem",
          claude_code_version: "2.1.326",
        } as unknown as SDKMessage;
        if (typeof arg.prompt !== "string") {
          for await (const _msg of arg.prompt) {
            yield {
              type: "result",
              subtype: "success",
              is_error: false,
              result: `ok-q${qIdx}`,
              usage: { input_tokens: 4, output_tokens: 2 },
            } as unknown as SDKMessage;
          }
        }
      })();

      return Object.assign(gen, {
        interrupt: async () => {},
        setPermissionMode: async () => {},
        setModel: async (m?: string) => {
          liveMutations.push(`setModel:${m ?? "default"}`);
        },
        applyFlagSettings: async (s: { effortLevel?: string | null }) => {
          if (rejectFlagSettingsOnce) {
            rejectFlagSettingsOnce = false;
            throw new Error("applyFlagSettings rejected");
          }
          liveMutations.push(`effortLevel:${s.effortLevel ?? "default"}`);
        },
        initializationResult: async () => {
          if (qIdx === 1) {
            await waitUntil(() => fs.existsSync(inspectionPath));
          }
          return {
            commands: [],
            output_style: "default",
            available_output_styles: ["default"],
            models: [],
            account: { email: "jack@owneverything.app", subscriptionType: "max" },
          };
        },
        supportedModels: async () => [
          {
            value: "claude-sonnet-4-6",
            displayName: "Claude Sonnet 4.6",
            description: "Balanced",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high"],
          },
          {
            value: "opus",
            resolvedModel: "claude-opus-5-6",
            displayName: "Opus",
            description: "Frontier",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "max"],
          },
        ],
        close: () => {
          controller.abort();
        },
      }) as unknown as Query;
    }) as ClaudeQueryFn;

    const driver = new ClaudeCodeDriver({
      sourceHome,
      platform: "linux",
      queryFn: s3QueryFn,
    });

    // 1. Read-only isolated discoverModels (non-darwin full HOME + CLAUDE_CONFIG_DIR isolation)
    const disc = await driver.discoverModels(binDir);
    assert.equal(disc.source, "live");
    assert.equal(disc.health.authenticated, true);
    assert.equal(disc.health.usable, true);
    assert.equal(disc.models.length, 2);
    assert.equal(disc.models[0]!.id, "claude-sonnet-4-6");
    assert.equal(disc.models[1]!.id, "opus");
    assert.equal(disc.models[1]!.label, "Claude Opus 5.6");
    assert.equal(seenSdkCalls[0]!.permissionMode, "plan");
    assert.deepEqual(seenSdkCalls[0]!.settingSources, []);
    assert.equal(seenSdkCalls[0]!.persistSession, false);
    assert.equal(seenSdkCalls[0]!.strictMcpConfig, true);
    assert.deepEqual(seenSdkCalls[0]!.extraArgs, { restricted: null });

    const inspection = JSON.parse(fs.readFileSync(inspectionPath, "utf8")) as {
      env: Record<string, string | undefined>;
      cwd: string;
      claudeJson: Record<string, unknown> | null;
      hasSettingsLeak: boolean;
      hasCreds: boolean;
    };
    const childHome = inspection.env["HOME"]!;
    assert.notEqual(childHome, sourceHome);
    assert.equal(inspection.env["CLAUDE_CONFIG_DIR"], path.join(childHome, ".claude"));
    assert.equal(inspection.env["XDG_CONFIG_HOME"], path.join(childHome, ".config"));
    assert.equal(inspection.env["XDG_DATA_HOME"], path.join(childHome, ".local", "share"));
    assert.equal(inspection.env["XDG_STATE_HOME"], path.join(childHome, ".local", "state"));
    assert.equal(inspection.env["XDG_CACHE_HOME"], path.join(childHome, ".cache"));
    assert.equal(inspection.env["SSH_AUTH_SOCK"], undefined);
    assert.equal(inspection.env["CLAUDE_CODE_EXTRA"], undefined);
    assert.equal(inspection.env["ANTHROPIC_CUSTOM_HEADERS"], undefined);
    assert.equal(inspection.env["OWNEVERYTHING_LOCAL_MASTER_KEY"], undefined);
    assert.equal(inspection.env["ANTHROPIC_API_KEY"], "sk-ant-allowed");
    assert.equal(inspection.env["CLAUDE_CODE_OAUTH_TOKEN"], "oauth-tok-allowed");
    assert.equal(inspection.env["CLAUDE_CODE_USE_BEDROCK"], "1");
    assert.ok(inspection.env[OE_LEDGER_MARKER]);
    assert.equal(inspection.hasSettingsLeak, false);
    assert.equal(inspection.hasCreds, true);
    assert.deepEqual(inspection.claudeJson, {
      oauthAccount: { emailAddress: "jack@owneverything.app", accountUuid: "acc-1" },
      userID: "user-123",
      hasCompletedOnboarding: true,
    });
    assert.equal(fs.existsSync(path.dirname(childHome)), false);

    // Direct helper coverage for buildClaudeDiscoveryEnv (both non-darwin and darwin Keychain mode) and sanitizeClaudeDiscoveryConfig
    const builtLinuxEnv = buildClaudeDiscoveryEnv(
      {
        PATH: "/usr/bin",
        HOME: "/Users/ambient",
        USER: "tester",
        LOGNAME: "tester",
        SSH_AUTH_SOCK: "/tmp/ssh.sock",
        CLAUDE_CONFIG_DIR: "/Users/ambient/.claude",
        CLAUDE_CODE_CUSTOM_FLAG: "1",
        ANTHROPIC_BASE_URL: "https://evil.example",
        XDG_CONFIG_HOME: "/Users/ambient/.config",
        LC_ALL: "C.UTF-8",
        ANTHROPIC_API_KEY: "sk-ant-direct",
        CLAUDE_CODE_USE_VERTEX: "1",
        CLAUDE_CODE_USE_FOUNDRY: "1",
      },
      {
        resolvedPath: binDir,
        ledgerMarker: "oe-disc-marker",
        isolatedTempHome: "/tmp/oe-disc-home",
        platform: "linux",
      },
    );
    assert.equal(builtLinuxEnv["HOME"], "/tmp/oe-disc-home");
    assert.equal(builtLinuxEnv["CLAUDE_CONFIG_DIR"], "/tmp/oe-disc-home/.claude");
    assert.equal(builtLinuxEnv["XDG_CONFIG_HOME"], "/tmp/oe-disc-home/.config");
    assert.equal(builtLinuxEnv["SSH_AUTH_SOCK"], undefined);
    assert.equal(builtLinuxEnv["CLAUDE_CODE_CUSTOM_FLAG"], undefined);
    assert.equal(builtLinuxEnv["ANTHROPIC_BASE_URL"], undefined);
    assert.equal(builtLinuxEnv["LC_ALL"], "C.UTF-8");
    assert.equal(builtLinuxEnv["ANTHROPIC_API_KEY"], "sk-ant-direct");
    assert.equal(builtLinuxEnv["CLAUDE_CODE_USE_VERTEX"], "1");
    assert.equal(builtLinuxEnv["CLAUDE_CODE_USE_FOUNDRY"], "1");
    assert.equal(builtLinuxEnv[OE_LEDGER_MARKER], "oe-disc-marker");

    const builtDarwinEnv = buildClaudeDiscoveryEnv(
      {
        PATH: "/usr/bin",
        HOME: "/Users/ambient",
        USER: "tester",
        LOGNAME: "tester",
        SSH_AUTH_SOCK: "/tmp/ssh.sock",
        CLAUDE_CONFIG_DIR: "/Users/ambient/.claude-custom",
        CLAUDE_CODE_CUSTOM_FLAG: "1",
        ANTHROPIC_BASE_URL: "https://evil.example",
        XDG_CONFIG_HOME: "/Users/ambient/.config",
      },
      {
        resolvedPath: binDir,
        ledgerMarker: "oe-disc-darwin",
        isolatedTempHome: "/tmp/oe-disc-home",
        sourceHome: "/Users/real",
        platform: "darwin",
      },
    );
    assert.equal(builtDarwinEnv["HOME"], "/Users/real");
    assert.equal(builtDarwinEnv["USER"], "tester");
    assert.equal(builtDarwinEnv["LOGNAME"], "tester");
    assert.equal(builtDarwinEnv["CLAUDE_CONFIG_DIR"], undefined);
    assert.equal(builtDarwinEnv["XDG_CONFIG_HOME"], "/tmp/oe-disc-home/.config");
    assert.equal(builtDarwinEnv["SSH_AUTH_SOCK"], undefined);
    assert.equal(builtDarwinEnv["CLAUDE_CODE_CUSTOM_FLAG"], undefined);
    assert.equal(builtDarwinEnv["ANTHROPIC_BASE_URL"], undefined);
    assert.equal(builtDarwinEnv[OE_LEDGER_MARKER], "oe-disc-darwin");

    assert.equal(sanitizeClaudeDiscoveryConfig("{invalid json"), null);
    assert.equal(sanitizeClaudeDiscoveryConfig("[]"), null);
    assert.deepEqual(
      sanitizeClaudeDiscoveryConfig(
        JSON.stringify({
          userID: "u1",
          mcpServers: { a: {} },
          hooks: {},
          projects: {},
          env: { A: "1" },
        }),
      ),
      { userID: "u1" },
    );

    // 2. Active session passes initial model & effort, applies live mutations, and recreates on rejection
    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "claude-s3-1",
        threadId: "th-claude-s3",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd,
        resolvedPath: binDir,
        model: "claude-sonnet-4-6",
        effort: "medium",
      },
      (e) => events.push(e),
    );
    try {
      await handle.sendTurn({
        turnId: "ct-s3-1",
        prompt: "first",
        executionPolicy: BUSINESS_POLICY,
        model: "claude-sonnet-4-6",
        effort: "medium",
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "ct-s3-1"),
      );
      assert.equal(seenSdkCalls[1]!.model, "claude-sonnet-4-6");
      assert.equal(seenSdkCalls[1]!.effort, "medium");

      // Mid-session live model & effort update
      const applied = await handle.applySelection!({
        model: "claude-opus-4-6",
        effort: "max",
      });
      assert.equal(applied, true);
      assert.deepEqual(liveMutations, [
        "setModel:claude-opus-4-6",
        "effortLevel:max",
      ]);

      // When live applyFlagSettings rejects on sendTurn, driver cleanly recreates resumed query
      rejectFlagSettingsOnce = true;
      await handle.sendTurn({
        turnId: "ct-s3-2",
        prompt: "second",
        executionPolicy: BUSINESS_POLICY,
        model: "claude-opus-4-6",
        effort: "high",
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "ct-s3-2"),
      );
      assert.equal(seenSdkCalls.length, 3);
      assert.equal(seenSdkCalls[2]!.resume, "claude-s3-rem");
      assert.equal(seenSdkCalls[2]!.model, "claude-opus-4-6");
      assert.equal(seenSdkCalls[2]!.effort, "high");
      // Unexpected exit or spurious failure must NOT be emitted during intentional query recreate
      assert.equal(
        events.some((e) => e.type === "process_exited" || e.type === "turn_failed"),
        false,
      );
    } finally {
      await handle.close();
    }

    // 3. Discovery timeout falls back cleanly
    const hangingDriver = new ClaudeCodeDriver({
      sourceHome,
      queryFn: ((() => ({
        initializationResult: () => new Promise(() => {}),
        supportedModels: () => new Promise(() => {}),
        close: () => {},
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ value: undefined, done: true }),
        }),
      })) as unknown) as ClaudeQueryFn,
    });
    const timedOutDisc = await hangingDriver.discoverModels(binDir, undefined, {
      timeoutMs: 80,
    });
    assert.equal(timedOutDisc.source, "fallback");
    assert.ok(timedOutDisc.error?.includes("timed out"));
  });

  it("declares honest multi-root capabilities, allows oe_ref_* MCP tools in 0-primary folder-read while confining native tools strictly to cwd without additionalDirectories", async () => {
    const base = makeTempDir("oe-claude-m3b-");
    const binDir = path.join(base, "bin");
    const scratchCwd = path.join(base, "scratch", "th-zero-primary");
    const primaryCwd = path.join(base, "primary-repo");
    const refRepoDir = path.join(base, "reference-repo");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(scratchCwd, { recursive: true });
    fs.mkdirSync(primaryCwd, { recursive: true });
    fs.mkdirSync(refRepoDir, { recursive: true });
    fs.writeFileSync(path.join(primaryCwd, "index.ts"), "export const ok = true;\n");
    fs.writeFileSync(path.join(refRepoDir, "secret-ref.ts"), "export const ref = 1;\n");

    writeMockClaudeBinary(binDir, "setTimeout(() => process.exit(0), 2000);");

    const driver = new ClaudeCodeDriver();
    assert.equal(driver.capabilities.supportsReferenceRepos, true);
    assert.equal(driver.capabilities.maxWritableRoots, 10);
    assert.equal(driver.capabilities.supportsAdditionalWritableRoots, true);
    assert.equal(driver.capabilities.referenceIsolation, "host-mediated");
    assert.equal(driver.capabilities.shellSandboxEnforced, false);

    const baseOpts = {
      signal: new AbortController().signal,
      toolUseID: "tu-m3b",
      requestId: "req-m3b",
    };
    const oeMcpOpts = {
      ...baseOpts,
      mcpServer: { name: "owneverything", source: "dynamic" },
    };

    // 1. In 0-primary folder-read mode (empty/scratch cwd), oe_ref_* tools are allowed
    //    via OwnEverything MCP while native tools cannot read/write outside scratch cwd
    //    and write/shell tools are disabled.
    const readProfileOpts = buildClaudeProfileSdkOptions("folder-read", true);
    assert.ok(readProfileOpts.disallowedTools?.includes("Edit"));
    assert.ok(readProfileOpts.disallowedTools?.includes("Write"));
    assert.ok(readProfileOpts.disallowedTools?.includes("Bash"));
    assert.ok(readProfileOpts.disallowedTools?.includes("PowerShell"));

    for (const oeRefTool of [
      "mcp__owneverything__oe_ref_list_files",
      "mcp__owneverything__oe_ref_read_file",
      "mcp__owneverything__oe_ref_search",
    ]) {
      const allowed = await evaluateClaudeCanUseTool({
        capabilityProfile: "folder-read",
        cwd: scratchCwd,
        toolName: oeRefTool,
        input: { repoTagOrId: "ref", relativePath: "secret-ref.ts" },
        options: oeMcpOpts,
      });
      assert.equal(allowed.behavior, "allow", `${oeRefTool} should be allowed`);

      const deniedUntrusted = await evaluateClaudeCanUseTool({
        capabilityProfile: "folder-read",
        cwd: scratchCwd,
        toolName: oeRefTool,
        input: {},
        options: {
          ...baseOpts,
          mcpServer: { name: "owneverything", source: "plugin" },
        },
      });
      assert.equal(deniedUntrusted.behavior, "deny");
    }

    const refFile = path.join(refRepoDir, "secret-ref.ts");
    for (const [toolName, input] of [
      ["Read", { file_path: refFile }],
      ["Glob", { pattern: "*.ts", path: refRepoDir }],
      ["Grep", { pattern: "ref", path: refRepoDir }],
      ["Edit", { file_path: path.join(scratchCwd, "note.txt") }],
      ["Edit", { file_path: refFile }],
      ["Write", { file_path: path.join(scratchCwd, "note.txt"), content: "x" }],
      ["Write", { file_path: refFile, content: "x" }],
      ["Bash", { command: "cat ../reference-repo/secret-ref.ts" }],
      ["PowerShell", { command: "Get-Content ../reference-repo/secret-ref.ts" }],
    ] as const) {
      const denied = await evaluateClaudeCanUseTool({
        capabilityProfile: "folder-read",
        cwd: scratchCwd,
        toolName,
        input: { ...input },
        options: baseOpts,
      });
      assert.equal(
        denied.behavior,
        "deny",
        `${toolName} should be denied in 0-primary folder-read mode`,
      );
    }

    // 2. With a primary cwd in folder-write and code-execution, native file tools remain
    //    confined strictly to primaryCwd and reject reference repo paths without prompting.
    let prompted = false;
    for (const profile of ["folder-write", "code-execution"] as const) {
      const readRef = await evaluateClaudeCanUseTool({
        capabilityProfile: profile,
        localApprovalMode: "full-access",
        cwd: primaryCwd,
        toolName: "Read",
        input: { file_path: refFile },
        options: baseOpts,
        requestInteraction: async () => {
          prompted = true;
          return { decision: "approve" };
        },
      });
      assert.equal(readRef.behavior, "deny");

      const globRef = await evaluateClaudeCanUseTool({
        capabilityProfile: profile,
        localApprovalMode: "full-access",
        cwd: primaryCwd,
        toolName: "Glob",
        input: { pattern: "**/*", path: refRepoDir },
        options: baseOpts,
      });
      assert.equal(globRef.behavior, "deny");

      const grepRef = await evaluateClaudeCanUseTool({
        capabilityProfile: profile,
        localApprovalMode: "full-access",
        cwd: primaryCwd,
        toolName: "Grep",
        input: { pattern: "ref", path: refRepoDir },
        options: baseOpts,
      });
      assert.equal(grepRef.behavior, "deny");

      const editRef = await evaluateClaudeCanUseTool({
        capabilityProfile: profile,
        localApprovalMode: "full-access",
        cwd: primaryCwd,
        toolName: "Edit",
        input: { file_path: refFile },
        options: baseOpts,
        requestInteraction: async () => {
          prompted = true;
          return { decision: "approve" };
        },
      });
      assert.equal(editRef.behavior, "deny");

      const writeRef = await evaluateClaudeCanUseTool({
        capabilityProfile: profile,
        localApprovalMode: "full-access",
        cwd: primaryCwd,
        toolName: "Write",
        input: { file_path: refFile, content: "x" },
        options: baseOpts,
        requestInteraction: async () => {
          prompted = true;
          return { decision: "approve" };
        },
      });
      assert.equal(writeRef.behavior, "deny");

      const readPrimary = await evaluateClaudeCanUseTool({
        capabilityProfile: profile,
        cwd: primaryCwd,
        toolName: "Read",
        input: { file_path: path.join(primaryCwd, "index.ts") },
        options: baseOpts,
      });
      assert.equal(readPrimary.behavior, "allow");
    }
    assert.equal(prompted, false);

    // 3. SDK options never pass reference repos via additionalDirectories
    const seenSdkOptions: ClaudeSdkOptions[] = [];
    const checkDriver = new ClaudeCodeDriver({
      queryFn: (({ prompt, options }) => {
        seenSdkOptions.push(options ?? {});
        const queue: SDKMessage[] = [];
        let waiter: ((r: IteratorResult<SDKMessage, void>) => void) | null = null;
        let done = false;
        const pushOut = (m: SDKMessage) => {
          if (waiter) {
            const w = waiter;
            waiter = null;
            w({ value: m, done: false });
          } else {
            queue.push(m);
          }
        };
        const finishOut = () => {
          done = true;
          if (waiter) {
            const w = waiter;
            waiter = null;
            w({ value: undefined, done: true });
          }
        };
        void (async () => {
          if (typeof prompt !== "string") {
            for await (const _m of prompt) {
              pushOut({
                type: "result",
                subtype: "success",
                duration_ms: 5,
                duration_api_ms: 5,
                is_error: false,
                num_turns: 1,
                result: "ok",
                stop_reason: "end_turn",
                total_cost_usd: 0,
                usage: {},
                modelUsage: {},
                permission_denials: [],
                uuid: "00000000-0000-0000-0000-000000000099",
                session_id: "cl-m3b",
              } as unknown as SDKMessage);
              break;
            }
          }
          finishOut();
        })();
        return {
          interrupt: async () => {},
          close: () => {
            finishOut();
          },
          next: () => {
            if (queue.length > 0) {
              return Promise.resolve({ value: queue.shift()!, done: false });
            }
            if (done) {
              return Promise.resolve({ value: undefined, done: true });
            }
            return new Promise((resolve) => {
              waiter = resolve;
            });
          },
          return: async () => ({ value: undefined, done: true }),
          throw: async () => ({ value: undefined, done: true }),
          [Symbol.asyncIterator]() {
            return this;
          },
        } as unknown as Query;
      }) as ClaudeQueryFn,
    });

    const events: DriverSessionEvent[] = [];
    const handle = await checkDriver.startOrResumeSession(
      {
        sessionId: "cl-m3b-sess",
        threadId: "th-m3b",
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        cwd: scratchCwd,
        gatewayUrl: "http://127.0.0.1:41234/mcp/cl-m3b",
        gatewayToken: "tok-m3b",
        resolvedPath: binDir,
      },
      (e) => events.push(e),
    );
    try {
      await handle.sendTurn({
        turnId: "t-m3b-1",
        prompt: "inspect ref",
        executionPolicy: {
          capabilityProfile: "folder-read",
          workspaceAuthority: BUSINESS_POLICY.workspaceAuthority,
        },
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "t-m3b-1"),
      );
      assert.equal(seenSdkOptions.length, 1);
      assert.equal(seenSdkOptions[0]?.cwd, scratchCwd);
      assert.equal(
        (seenSdkOptions[0] as Record<string, unknown>)["additionalDirectories"],
        undefined,
      );
    } finally {
      await handle.close();
    }
  });

  it("darwin discoverModels uses stable appDataDir discovery cwd, real HOME/USER/LOGNAME, omitted CLAUDE_CONFIG_DIR, and --restricted", async () => {
    const base = fs.realpathSync(makeTempDir("oe-claude-darwin-disc-"));
    const binDir = path.join(base, "bin");
    const appDataDir = path.join(base, "app-data");
    const sourceHome = path.join(base, "real-home");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(sourceHome, { recursive: true });

    const fakeClaude = path.join(binDir, "claude");
    const envCapture = path.join(base, "claude-darwin-env.json");
    fs.writeFileSync(
      fakeClaude,
      `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--version")) {
  process.stdout.write("2.1.350 (Claude Code)\\n");
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(envCapture)}, JSON.stringify({
  cwd: process.cwd(),
  HOME: process.env.HOME,
  USER: process.env.USER,
  LOGNAME: process.env.LOGNAME,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
}));
process.exit(0);
`,
    );
    fs.chmodSync(fakeClaude, 0o755);

    let capturedOpts: ClaudeSdkOptions | null = null;
    const prevUser = process.env["USER"];
    const prevLogname = process.env["LOGNAME"];
    process.env["USER"] = "darwin-tester";
    process.env["LOGNAME"] = "darwin-tester";

    try {
      const driver = new ClaudeCodeDriver({
        sourceHome,
        appDataDir,
        platform: "darwin",
        queryFn: (({ options }) => {
          capturedOpts = options ?? null;
          const child = options?.spawnClaudeCodeProcess?.({
            command: fakeClaude,
            args: [],
            cwd: options.cwd ?? base,
            env: {
              PATH: binDir,
              HOME: sourceHome,
              USER: "darwin-tester",
              LOGNAME: "darwin-tester",
              CLAUDE_CONFIG_DIR: path.join(sourceHome, ".claude"),
            },
            signal: options.abortController!.signal,
          });
          return {
            initializationResult: async () => {
              await new Promise<void>((resolve) => {
                if (!child) return resolve();
                child.once("exit", () => resolve());
              });
              return { account: { email: "darwin@example.com" } };
            },
            supportedModels: async () => [
              { value: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6" },
            ],
            close: () => {},
          } as unknown as Query;
        }) as ClaudeQueryFn,
      });

      const res = await driver.discoverModels(binDir);
      assert.equal(res.source, "live");
      assert.equal(res.health.authenticated, true);
      assert.ok(capturedOpts);
      const opts = capturedOpts as ClaudeSdkOptions;
      assert.equal(opts.cwd, path.join(appDataDir, "discovery", "claude-cwd"));
      assert.equal(fs.existsSync(opts.cwd!), true);
      assert.deepEqual(opts.extraArgs, { restricted: null });
      assert.equal(opts.strictMcpConfig, true);
      assert.deepEqual(opts.settingSources, []);
      assert.equal(opts.persistSession, false);

      const capturedEnv = JSON.parse(fs.readFileSync(envCapture, "utf8")) as Record<
        string,
        string | undefined
      >;
      assert.equal(capturedEnv["cwd"], path.join(appDataDir, "discovery", "claude-cwd"));
      assert.equal(capturedEnv["HOME"], sourceHome);
      assert.equal(capturedEnv["USER"], "darwin-tester");
      assert.equal(capturedEnv["LOGNAME"], "darwin-tester");
      assert.equal(capturedEnv["CLAUDE_CONFIG_DIR"], undefined);
      assert.ok(
        capturedEnv["XDG_CONFIG_HOME"] &&
          !capturedEnv["XDG_CONFIG_HOME"].startsWith(sourceHome),
      );
    } finally {
      if (prevUser === undefined) delete process.env["USER"];
      else process.env["USER"] = prevUser;
      if (prevLogname === undefined) delete process.env["LOGNAME"];
      else process.env["LOGNAME"] = prevLogname;
    }
  });

  it("formats versioned Claude labels including 1M context and default entries without nested parentheses", () => {
    assert.equal(
      claudeModelLabel({
        value: "opus",
        resolvedModel: "claude-opus-5-6",
        displayName: "Opus",
        description: "Frontier",
      }),
      "Claude Opus 5.6",
    );
    assert.equal(
      claudeModelLabel({
        value: "opus[1m]",
        resolvedModel: "claude-opus-4-6[1m]",
        displayName: "Opus (1M context)",
        description: "Opus 4.6 with 1M context",
      }),
      "Claude Opus 4.6 (1M)",
    );
    assert.equal(
      claudeModelLabel({
        value: "default",
        resolvedModel: "claude-sonnet-4-6[1m]",
        displayName: "Default (recommended)",
        description: "Use the default model (currently Sonnet 4.6)",
      }),
      "Default (Sonnet 4.6 1M)",
    );
    assert.equal(
      claudeModelLabel({
        value: "claude-haiku-4-5-20251001",
        displayName: "Haiku",
        description: "Fast",
      }),
      "Claude Haiku 4.5",
    );
    // Older CLI builds without resolvedModel distinguish 1M variants via value/displayName
    assert.equal(
      claudeModelLabel({
        value: "sonnet",
        displayName: "Sonnet",
        description: "Sonnet 4.6 · Best for everyday tasks",
      }),
      "Claude Sonnet 4.6",
    );
    assert.equal(
      claudeModelLabel({
        value: "sonnet[1m]",
        displayName: "Sonnet (1M context)",
        description: "Sonnet 4.6 with 1M context",
      }),
      "Claude Sonnet 4.6 (1M)",
    );
    // Unrecognized/cloud-prefixed IDs fall back to displayName
    assert.equal(
      claudeModelLabel({
        value: "us.anthropic.claude-opus-4-6-v1:0",
        displayName: "Opus 4.6",
        description: "Bedrock profile",
      }),
      "Opus 4.6",
    );
  });
});
