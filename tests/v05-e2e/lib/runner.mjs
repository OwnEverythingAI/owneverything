import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { launchChromium } from "./browser.mjs";
import { getComposeServices } from "./cli.mjs";
import {
  assertDisposableDatabaseUrl,
  createDbInspector,
  createDisposableDatabase,
  dropDisposableDatabase,
  loadPostgresDriver,
  runBootMigrate,
  runSqlAdmin,
} from "./db.mjs";
import { HttpClient } from "./http.mjs";
import { McpClient } from "./mcp.mjs";
import { startOwnEverythingServer } from "./server.mjs";

const BUILTIN_SECRET_PATTERNS = [
  /oe_(?:agent|run)_[A-Za-z0-9_-]{20,}/g,
  /xoxb-[A-Za-z0-9-]{10,}/g,
  /sk-ant-[A-Za-z0-9_-]{12,}/g,
];

export class SecretRegistry {
  constructor() {
    this.secrets = new Map();
  }

  add(label, value) {
    if (typeof value === "string" && value.length >= 8) {
      this.secrets.set(value, label);
    }
  }

  scanText(text, sourceLabel = "output") {
    if (!text) return [];
    const leaks = [];
    for (const [secret, label] of this.secrets.entries()) {
      if (text.includes(secret)) {
        leaks.push({ kind: "registered", label, source: sourceLabel });
      }
    }
    for (const pattern of BUILTIN_SECRET_PATTERNS) {
      const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
      const re = new RegExp(pattern.source, flags);
      for (const match of text.matchAll(re)) {
        leaks.push({
          kind: "pattern",
          label: pattern.source,
          samplePrefix: match[0].slice(0, 12),
          source: sourceLabel,
        });
      }
    }
    return leaks;
  }
}

export class TestRegistry {
  constructor() {
    this.cases = [];
    this.byId = new Map();
  }

  register(spec) {
    assert.ok(spec.id, "Test spec must have an id");
    assert.ok(!this.byId.has(spec.id), `Duplicate test id: ${spec.id}`);
    assert.ok([1, 2, 3, 4, 5].includes(spec.tier), `Invalid tier on ${spec.id}`);
    assert.ok(Array.isArray(spec.features) && spec.features.length > 0, `Missing features on ${spec.id}`);
    assert.ok(Array.isArray(spec.requires) && spec.requires.length > 0, `Missing requires on ${spec.id}`);
    assert.equal(typeof spec.run, "function", `Missing run() on ${spec.id}`);
    this.byId.set(spec.id, spec);
    this.cases.push(spec);
  }

  filter({ tiers = null, features = null } = {}) {
    return this.cases.filter((tc) => {
      if (tiers && !tiers.includes(tc.tier)) return false;
      if (features && features.length > 0) {
        const needleSet = new Set(features.map((f) => f.toLowerCase()));
        const hay = [
          tc.id.toLowerCase(),
          tc.area?.toLowerCase() ?? "",
          ...tc.features.map((f) => f.toLowerCase()),
        ];
        const hit = hay.some((item) => needleSet.has(item));
        if (!hit) return false;
      }
      return true;
    });
  }
}

export function createHarness(config, secretRegistry) {
  const createdTempDirs = [];
  let sharedTemplateDb = null;
  let sharedBrowser = null;

  async function ensureTemplateDb() {
    if (sharedTemplateDb) return sharedTemplateDb;
    const tpl = await createDisposableDatabase(config.repoRoot, config.databaseUrl, {
      prefix: "v05_e2e_tpl",
    });
    sharedTemplateDb = tpl;
    return tpl;
  }

  async function getBrowser() {
    if (!sharedBrowser) {
      sharedBrowser = await launchChromium(config.repoRoot, {
        headless: config.headless,
      });
    }
    return sharedBrowser;
  }

  function makeTempDir(label = "run") {
    const safeLabel = String(label).replace(/[^a-zA-Z0-9_-]/g, "-");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `owneverything-e2e-${safeLabel}-`));
    createdTempDirs.push(dir);
    return dir;
  }

  /**
   * Provisions a completely isolated temp Postgres DB + OwnEverything production server
   * + bootstrapped owner HTTP client (or connects to --base-url when supplied).
   */
  async function withWorkspace(
    {
      bootstrapOwner = true,
      serverEnv = {},
      embeddedWorker = "1",
      embeddedWorkerLoops = "1",
      mode = "local",
      appEncryptionKey = undefined,
      agentEncryptionKey = undefined,
      forceFreshServer = false,
      omitKeys = [],
    } = {},
    fn,
  ) {
    if (!config.isolatedMode && !forceFreshServer) {
      const client = new HttpClient(config.baseUrl, { secretRegistry });
      let owner = null;
      if (bootstrapOwner) {
        if (config.ownerEmail && config.ownerPassword) {
          const signInRes = await client.signIn(config.ownerEmail, config.ownerPassword);
          assert.equal(signInRes.status, 200, `External owner sign-in failed: ${signInRes.text}`);
          owner = { email: config.ownerEmail, password: config.ownerPassword, client };
        } else if (config.setupCode) {
          const email = `owner-${randomUUID().slice(0, 8)}@e2e.local`;
          const password = `E2ePass-${randomBytes(12).toString("hex")}`;
          const setupRes = await client.setupWorkspace({
            code: config.setupCode,
            name: "E2E Owner",
            email,
            password,
          });
          assert.equal(setupRes.status, 200, `External setup failed: ${setupRes.text}`);
          const signInRes = await client.signIn(email, password);
          assert.equal(signInRes.status, 200, `External owner sign-in failed: ${signInRes.text}`);
          owner = { email, password, client };
        }
      }
      const db = config.databaseUrl
        ? createDbInspector(config.repoRoot, config.databaseUrl)
        : null;
      try {
        return await fn({
          baseUrl: config.baseUrl,
          organizationId: process.env["OWNEVERYTHING_ORGANIZATION_ID"] ?? "local",
          databaseUrl: config.databaseUrl,
          pluginApiPath: config.pluginApiPath,
          client,
          owner,
          db,
          server: null,
          getBrowser,
          makeTempDir,
          createMcpClient: (token) => new McpClient(config.baseUrl, token, { secretRegistry }),
        });
      } finally {
        if (db) await db.close().catch(() => {});
      }
    }

    // Isolated disposable Postgres + server mode
    assertDisposableDatabaseUrl(config.databaseUrl);
    let tempDb = null;
    if (mode !== "demo") {
      const tpl = await ensureTemplateDb();
      tempDb = await createDisposableDatabase(config.repoRoot, config.databaseUrl, {
        templateDbName: tpl.dbName,
      });
    }

    const server = await startOwnEverythingServer(config.repoRoot, {
      databaseUrl: tempDb?.databaseUrl ?? null,
      mode,
      embeddedWorker,
      embeddedWorkerLoops,
      extraEnv: serverEnv,
      omitKeys,
      ...(appEncryptionKey !== undefined ? { appEncryptionKey } : {}),
      ...(agentEncryptionKey !== undefined ? { agentEncryptionKey } : {}),
      secretRegistry,
    });

    const db = tempDb ? createDbInspector(config.repoRoot, tempDb.databaseUrl) : null;
    const client = new HttpClient(server.baseUrl, { secretRegistry });
    let owner = null;

    try {
      if (bootstrapOwner && mode !== "demo") {
        assert.ok(server.setupCode, "Server did not emit Workspace setup code");
        const email = `owner-${randomUUID().slice(0, 8)}@e2e.local`;
        const password = `E2ePass-${randomBytes(12).toString("hex")}`;
        const setupRes = await client.setupWorkspace({
          code: server.setupCode,
          name: "Workspace Owner",
          email,
          password,
        });
        assert.equal(setupRes.status, 200, `POST /api/setup failed: ${setupRes.text}`);
        const signInRes = await client.signIn(email, password);
        assert.equal(signInRes.status, 200, `Owner sign-in failed: ${signInRes.text}`);
        const members = await client.action("team.member.list", {});
        const me = members.find((m) => m.email === email);
        owner = { userId: me?.id, name: "Workspace Owner", email, password, client };
      }

      const result = await fn({
        baseUrl: server.baseUrl,
        organizationId: server.organizationId,
        agentEncryptionKey: server.agentEncryptionKey,
        appEncryptionKey: server.appEncryptionKey,
        databaseUrl: tempDb?.databaseUrl ?? null,
        pluginApiPath: config.pluginApiPath,
        client,
        owner,
        db,
        server,
        getBrowser,
        makeTempDir,
        createMcpClient: (token) => new McpClient(server.baseUrl, token, { secretRegistry }),
      });

      // Secret leak check across server logs and captured HTTP responses
      const stdoutWithoutSetupBanner = server
        .getStdout()
        .replace(/^Workspace setup code:\s*[a-f0-9]{64}\r?\n?/m, "");
      const stdoutLeaks = secretRegistry.scanText(stdoutWithoutSetupBanner, "server.stdout");
      const stderrLeaks = secretRegistry.scanText(server.getStderr(), "server.stderr");
      const httpLeaks = secretRegistry.scanText(client.capturedBodies.join("\n"), "http.responses");
      const allLeaks = [...stdoutLeaks, ...stderrLeaks, ...httpLeaks];
      assert.deepEqual(
        allLeaks,
        [],
        `Secret leak detected: ${JSON.stringify(allLeaks)}`,
      );

      return result;
    } finally {
      if (db) await db.close().catch(() => {});
      await server.stop().catch(() => {});
      if (tempDb && !config.keep) {
        await tempDb.drop().catch(() => {});
      }
    }
  }

  async function cleanup() {
    if (sharedBrowser) {
      await sharedBrowser.close().catch(() => {});
      sharedBrowser = null;
    }
    if (sharedTemplateDb && !config.keep) {
      await dropDisposableDatabase(
        config.repoRoot,
        config.databaseUrl,
        sharedTemplateDb.dbName,
      ).catch(() => {});
      sharedTemplateDb = null;
    }
    for (const dir of createdTempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  return {
    config,
    secretRegistry,
    withWorkspace,
    getBrowser,
    makeTempDir,
    cleanup,
    loadPostgresDriver: () => loadPostgresDriver(config.repoRoot),
    runBootMigrate: (url) => runBootMigrate(config.repoRoot, url),
    runSqlAdmin: (url, stmt) => runSqlAdmin(config.repoRoot, url, stmt),
    getComposeServices: () => getComposeServices(config.repoRoot),
  };
}

export function canSatisfyRequires(tc, config) {
  if (tc.requires.includes("db") && !config.databaseUrl) {
    return "DATABASE_URL is not configured for DB inspection";
  }
  if (
    config.isolatedMode &&
    !config.databaseUrl &&
    tc.id !== "T1-A1-04" &&
    tc.id !== "T2-A5-04" &&
    tc.id !== "T2-A5-05" &&
    (tc.requires.includes("http") || tc.requires.includes("browser"))
  ) {
    return "DATABASE_URL is required in isolated server mode";
  }
  if (tc.requires.includes("cli") && (!config.isolatedMode && !config.databaseUrl)) {
    return "CLI tests require local repo + DATABASE_URL";
  }
  if (tc.requires.includes("isolated-server") && !config.isolatedMode) {
    return "Test mutates server process env/bootstrap and requires isolated server mode";
  }
  return null;
}
