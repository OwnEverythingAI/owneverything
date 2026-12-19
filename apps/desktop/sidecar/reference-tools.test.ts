import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { pinDirectoryIdentity } from "./policy.ts";
import {
  MAX_REF_LIST_ENTRIES,
  MAX_REF_READ_BYTES,
  MAX_REF_SEARCH_HITS,
  executeReferenceTool,
  executeReferenceToolAsync,
  getReferenceToolDescriptors,
} from "./reference-tools.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Host-mediated reference repo tools (oe_ref_*)", () => {
  it("lists files, skips .git and node_modules, enforces 200-entry cap, and re-verifies folder grants", () => {
    const grantedRoot = makeTempDir("oe-ref-grant-");
    const repoA = path.join(grantedRoot, "repo-a");
    fs.mkdirSync(path.join(repoA, "src"), { recursive: true });
    fs.mkdirSync(path.join(repoA, ".git", "objects"), { recursive: true });
    fs.mkdirSync(path.join(repoA, "node_modules", "pkg"), { recursive: true });

    fs.writeFileSync(path.join(repoA, ".git", "HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(path.join(repoA, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    for (let i = 0; i < 210; i++) {
      fs.writeFileSync(
        path.join(repoA, "src", `file-${String(i).padStart(3, "0")}.ts`),
        `export const n${i} = ${i};\n`,
      );
    }

    let currentGrants = [grantedRoot];
    const ctx = {
      referenceRoots: [
        {
          repositoryId: "wrep_a",
          shortTag: "ra",
          name: "Repo A",
          rootPath: repoA,
        },
      ],
      getGrantedFolders: () => currentGrants,
    };

    const descriptors = getReferenceToolDescriptors();
    assert.deepEqual(
      descriptors.map((d) => d["name"]),
      ["oe_ref_list_files", "oe_ref_read_file", "oe_ref_search"],
    );

    const listRes = executeReferenceTool(
      "oe_ref_list_files",
      { repoTagOrId: "ra" },
      ctx,
    );
    assert.notEqual(listRes.isError, true);
    const listed = listRes.structuredContent as {
      entries: Array<{ path: string; type: string }>;
      truncated: boolean;
    };
    assert.equal(listed.entries.length, MAX_REF_LIST_ENTRIES);
    assert.equal(listed.truncated, true);
    assert.equal(
      listed.entries.some((e) => e.path.includes(".git") || e.path.includes("node_modules")),
      false,
    );

    // Subpath works and rejects .git
    const subRes = executeReferenceTool(
      "oe_ref_list_files",
      { repoTagOrId: "wrep_a", subpath: "src", maxEntries: 5 },
      ctx,
    );
    assert.equal(
      (subRes.structuredContent as { entries: unknown[] }).entries.length,
      5,
    );

    const gitRes = executeReferenceTool(
      "oe_ref_list_files",
      { repoTagOrId: "ra", subpath: ".git" },
      ctx,
    );
    assert.equal(gitRes.isError, true);
    assert.match(gitRes.content[0]!.text, /FORBIDDEN_PATH|\.git/i);

    // Revoking grant blocks subsequent calls immediately
    currentGrants = [];
    const revokedRes = executeReferenceTool(
      "oe_ref_list_files",
      { repoTagOrId: "ra" },
      ctx,
    );
    assert.equal(revokedRes.isError, true);
    assert.match(revokedRes.content[0]!.text, /NO_GRANTED_FOLDERS/);
  });

  it("reads files with 64 KiB cap, line ranges, rejects .git, binary files, traversal, and escaping symlinks", () => {
    const grantedRoot = makeTempDir("oe-ref-read-grant-");
    const outsideDir = makeTempDir("oe-ref-outside-");
    const repoB = path.join(grantedRoot, "repo-b");
    fs.mkdirSync(path.join(repoB, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repoB, "docs"), { recursive: true });

    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "TOP_SECRET_OUTSIDE");
    fs.writeFileSync(path.join(repoB, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
    fs.writeFileSync(path.join(repoB, "docs", "readme.md"), "line 1\nline 2\nline 3\nline 4\n");
    fs.writeFileSync(path.join(repoB, "large.txt"), "A".repeat(80 * 1024));
    fs.writeFileSync(path.join(repoB, "image.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    fs.symlinkSync(path.join(outsideDir, "secret.txt"), path.join(repoB, "escape-link.txt"));
    fs.symlinkSync(path.join(repoB, ".git", "config"), path.join(repoB, "git-link.txt"));
    fs.symlinkSync(path.join(repoB, "docs", "readme.md"), path.join(repoB, "safe-link.md"));

    const ctx = {
      referenceRoots: [
        {
          repositoryId: "wrep_b",
          shortTag: "rb",
          name: "Repo B",
          rootPath: repoB,
        },
      ],
      getGrantedFolders: () => [grantedRoot],
    };

    // Bounded line range
    const linesRes = executeReferenceTool(
      "oe_ref_read_file",
      { repoTagOrId: "rb", relativePath: "docs/readme.md", startLine: 2, endLine: 3 },
      ctx,
    );
    assert.notEqual(linesRes.isError, true);
    assert.equal(linesRes.structuredContent!["content"], "line 2\nline 3");

    // 64 KiB cap
    const largeRes = executeReferenceTool(
      "oe_ref_read_file",
      { repoTagOrId: "rb", relativePath: "large.txt" },
      ctx,
    );
    assert.notEqual(largeRes.isError, true);
    assert.equal(largeRes.structuredContent!["byteLength"], MAX_REF_READ_BYTES);
    assert.equal(largeRes.structuredContent!["truncated"], true);

    // Binary file rejected
    const binRes = executeReferenceTool(
      "oe_ref_read_file",
      { repoTagOrId: "rb", relativePath: "image.bin" },
      ctx,
    );
    assert.equal(binRes.isError, true);
    assert.match(binRes.content[0]!.text, /BINARY_FILE/);

    // .git rejected (direct and via symlink)
    const gitRes = executeReferenceTool(
      "oe_ref_read_file",
      { repoTagOrId: "rb", relativePath: ".git/config" },
      ctx,
    );
    assert.equal(gitRes.isError, true);
    assert.match(gitRes.content[0]!.text, /FORBIDDEN_PATH/);

    const gitLinkRes = executeReferenceTool(
      "oe_ref_read_file",
      { repoTagOrId: "rb", relativePath: "git-link.txt" },
      ctx,
    );
    assert.equal(gitLinkRes.isError, true);
    assert.match(gitLinkRes.content[0]!.text, /FORBIDDEN_PATH/);

    // Traversal rejected
    const travRes = executeReferenceTool(
      "oe_ref_read_file",
      { repoTagOrId: "rb", relativePath: "../outside/secret.txt" },
      ctx,
    );
    assert.equal(travRes.isError, true);
    assert.match(travRes.content[0]!.text, /PATH_TRAVERSAL/);

    // Escaping symlink rejected
    const escapeRes = executeReferenceTool(
      "oe_ref_read_file",
      { repoTagOrId: "rb", relativePath: "escape-link.txt" },
      ctx,
    );
    assert.equal(escapeRes.isError, true);
    assert.match(escapeRes.content[0]!.text, /SYMLINK_ESCAPE/);

    // Contained symlink allowed
    const safeLinkRes = executeReferenceTool(
      "oe_ref_read_file",
      { repoTagOrId: "rb", relativePath: "safe-link.md" },
      ctx,
    );
    assert.notEqual(safeLinkRes.isError, true);
    assert.match(String(safeLinkRes.structuredContent!["content"]), /line 1/);
  });

  it("searches across reference repos, skips .git/node_modules/binary/escaping symlinks, and caps at 100 hits", () => {
    const grantedRoot = makeTempDir("oe-ref-search-grant-");
    const outsideDir = makeTempDir("oe-ref-search-out-");
    const repoC = path.join(grantedRoot, "repo-c");
    fs.mkdirSync(path.join(repoC, "src"), { recursive: true });
    fs.mkdirSync(path.join(repoC, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repoC, "node_modules"), { recursive: true });

    fs.writeFileSync(path.join(outsideDir, "leak.ts"), "NEEDLE_TOKEN outside\n");
    fs.symlinkSync(path.join(outsideDir, "leak.ts"), path.join(repoC, "src", "leak-link.ts"));
    fs.writeFileSync(path.join(repoC, ".git", "commit-msg"), "NEEDLE_TOKEN in git\n");
    fs.writeFileSync(path.join(repoC, "node_modules", "mod.js"), "NEEDLE_TOKEN in node_modules\n");
    fs.writeFileSync(path.join(repoC, "src", "bin.dat"), Buffer.from([0x00, 0x4e, 0x45, 0x45]));

    const lines = Array.from({ length: 120 }, (_, i) => `const hit_${i} = "NEEDLE_TOKEN";`).join("\n");
    fs.writeFileSync(path.join(repoC, "src", "many.ts"), lines);

    const ctx = {
      referenceRoots: [
        {
          repositoryId: "wrep_c",
          shortTag: "rc",
          name: "Repo C",
          rootPath: repoC,
        },
      ],
      getGrantedFolders: () => [grantedRoot],
    };

    const searchRes = executeReferenceTool(
      "oe_ref_search",
      { query: "NEEDLE_TOKEN", pathGlob: "src/**/*.ts" },
      ctx,
    );
    assert.notEqual(searchRes.isError, true);
    const data = searchRes.structuredContent as {
      hits: Array<{ path: string; line: number; text: string }>;
      truncated: boolean;
    };
    assert.equal(data.hits.length, MAX_REF_SEARCH_HITS);
    assert.equal(data.truncated, true);
    assert.equal(
      data.hits.some(
        (h) =>
          h.path.includes(".git") ||
          h.path.includes("node_modules") ||
          h.path.includes("leak-link"),
      ),
      false,
    );
  });

  it("enforces pinned root directory identity, visited/scanned work budgets, and AbortSignal cancellation", async () => {
    const grantedRoot = makeTempDir("oe-ref-pin-grant-");
    const swappedOutside = makeTempDir("oe-ref-pin-swap-");
    const repoPin = path.join(grantedRoot, "repo-pin");
    fs.mkdirSync(repoPin, { recursive: true });
    fs.writeFileSync(path.join(repoPin, "a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(repoPin, "b.ts"), "export const b = 2;\n");
    fs.writeFileSync(path.join(swappedOutside, "secret.ts"), "SWAPPED_SECRET\n");

    const pinnedIdentity = pinDirectoryIdentity(repoPin);

    // 1. Work budget cap on visited entries / scanned bytes
    const budgetRes = await executeReferenceToolAsync(
      "oe_ref_list_files",
      { repoTagOrId: "rp" },
      {
        referenceRoots: [
          {
            repositoryId: "wrep_pin",
            shortTag: "rp",
            name: "Repo Pin",
            rootPath: repoPin,
            pinnedIdentity,
          },
        ],
        getGrantedFolders: () => [grantedRoot],
        maxVisitedEntries: 1,
      },
    );
    assert.notEqual(budgetRes.isError, true);
    const budgetContent = budgetRes.structuredContent as {
      entries: Array<{ path: string }>;
      truncated: boolean;
    };
    assert.equal(budgetContent.truncated, true);
    assert.ok(budgetContent.entries.length <= 1);

    // 2. AbortSignal cancellation before/during execution fails closed
    const ac = new AbortController();
    ac.abort();
    const abortRes = await executeReferenceToolAsync(
      "oe_ref_search",
      { query: "export" },
      {
        referenceRoots: [
          {
            repositoryId: "wrep_pin",
            shortTag: "rp",
            name: "Repo Pin",
            rootPath: repoPin,
            pinnedIdentity,
          },
        ],
        getGrantedFolders: () => [grantedRoot],
        signal: ac.signal,
      },
    );
    assert.equal(abortRes.isError, true);
    assert.match(abortRes.content[0]!.text, /ABORTED/);

    // 3. Swapping directory to symlink outside grant rejects cleanly
    fs.rmSync(repoPin, { recursive: true, force: true });
    fs.symlinkSync(swappedOutside, repoPin);
    const swappedRes = await executeReferenceToolAsync(
      "oe_ref_read_file",
      { repoTagOrId: "rp", relativePath: "secret.ts" },
      {
        referenceRoots: [
          {
            repositoryId: "wrep_pin",
            shortTag: "rp",
            name: "Repo Pin",
            rootPath: repoPin,
            pinnedIdentity,
          },
        ],
        getGrantedFolders: () => [grantedRoot],
      },
    );
    assert.equal(swappedRes.isError, true);
    assert.match(swappedRes.content[0]!.text, /SYMLINK_ESCAPE|ROOT_CHANGED|WORKING_DIR_NOT_GRANTED/);

    // 4. Swapping directory to another real directory inside grantedRoot still trips pinned identity ROOT_CHANGED
    const swappedInside = path.join(grantedRoot, "repo-inside-swap");
    fs.mkdirSync(swappedInside, { recursive: true });
    fs.writeFileSync(path.join(swappedInside, "secret.ts"), "INODE_SWAPPED\n");
    fs.unlinkSync(repoPin);
    fs.renameSync(swappedInside, repoPin);
    const inodeSwappedRes = await executeReferenceToolAsync(
      "oe_ref_read_file",
      { repoTagOrId: "rp", relativePath: "secret.ts" },
      {
        referenceRoots: [
          {
            repositoryId: "wrep_pin",
            shortTag: "rp",
            name: "Repo Pin",
            rootPath: repoPin,
            pinnedIdentity,
          },
        ],
        getGrantedFolders: () => [grantedRoot],
      },
    );
    assert.equal(inodeSwappedRes.isError, true);
    assert.match(inodeSwappedRes.content[0]!.text, /ROOT_CHANGED/);
  });
});
