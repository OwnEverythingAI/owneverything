import fs from "node:fs";
import path from "node:path";
import {
  type PinnedDirectoryIdentity,
  PolicyError,
  assertGrantedWorkingDir,
  isPathContainedWithin,
  pinDirectoryIdentity,
  verifyPinnedDirectoryIdentity,
} from "./policy.ts";

export const REFERENCE_TOOL_NAMES = new Set([
  "oe_ref_list_files",
  "oe_ref_read_file",
  "oe_ref_search",
] as const);

export type ReferenceToolName =
  | "oe_ref_list_files"
  | "oe_ref_read_file"
  | "oe_ref_search";

export const MAX_REF_LIST_ENTRIES = 200;
export const MAX_REF_READ_BYTES = 64 * 1024;
export const MAX_REF_SEARCH_HITS = 100;
export const MAX_REF_VISITED_ENTRIES = 5000;
export const MAX_REF_SEARCH_TOTAL_BYTES = 2 * 1024 * 1024;
export const MAX_REF_WORK_MS = 2000;
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const BINARY_PROBE_BYTES = 8192;

export interface ReferenceRepoRoot {
  readonly repositoryId: string | null;
  readonly shortTag?: string | null | undefined;
  readonly name?: string | null | undefined;
  readonly rootPath: string;
  readonly pinnedIdentity?: PinnedDirectoryIdentity | undefined;
}

export interface ReferenceToolExecutionContext {
  readonly referenceRoots: readonly ReferenceRepoRoot[];
  readonly getGrantedFolders: () => readonly string[];
  readonly signal?: AbortSignal | undefined;
  readonly maxVisitedEntries?: number | undefined;
  readonly maxScannedBytes?: number | undefined;
  readonly maxDurationMs?: number | undefined;
}

export class ReferenceToolError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ReferenceToolError";
    this.code = code;
  }
}

export function isReferenceToolName(name: string): name is ReferenceToolName {
  return REFERENCE_TOOL_NAMES.has(name as ReferenceToolName);
}

export function getReferenceToolDescriptors(): Array<Record<string, unknown>> {
  return [
    {
      name: "oe_ref_list_files",
      description:
        "List files and directories inside an attached read-only reference repository (ignores .git and node_modules, capped at 200 entries).",
      inputSchema: {
        type: "object",
        properties: {
          repoTagOrId: {
            type: "string",
            description:
              "Repository ID, shortTag, or name of the attached reference repository.",
          },
          subpath: {
            type: "string",
            description: "Optional relative subdirectory path within the repository.",
          },
          maxEntries: {
            type: "number",
            description: "Maximum entries to return (1-200, default 200).",
          },
        },
        required: ["repoTagOrId"],
      },
    },
    {
      name: "oe_ref_read_file",
      description:
        "Read UTF-8 text from a file inside an attached read-only reference repository (capped at 64 KiB, rejects binary files and .git).",
      inputSchema: {
        type: "object",
        properties: {
          repoTagOrId: {
            type: "string",
            description:
              "Repository ID, shortTag, or name of the attached reference repository.",
          },
          relativePath: {
            type: "string",
            description: "Relative file path inside the reference repository.",
          },
          startLine: {
            type: "number",
            description: "Optional 1-indexed starting line number.",
          },
          endLine: {
            type: "number",
            description: "Optional 1-indexed inclusive ending line number.",
          },
        },
        required: ["repoTagOrId", "relativePath"],
      },
    },
    {
      name: "oe_ref_search",
      description:
        "Search text across attached read-only reference repositories (ignores .git and node_modules, capped at 100 matches).",
      inputSchema: {
        type: "object",
        properties: {
          repoTagOrId: {
            type: "string",
            description:
              "Optional repository ID, shortTag, or name to scope the search.",
          },
          query: {
            type: "string",
            description: "Non-empty search text to match in file contents.",
          },
          pathGlob: {
            type: "string",
            description: "Optional relative glob filter (e.g. 'src/**/*.ts').",
          },
          maxResults: {
            type: "number",
            description: "Maximum matches to return (1-100, default 100).",
          },
        },
        required: ["query"],
      },
    },
  ];
}

function splitPathSegments(relPath: string): string[] {
  return relPath.replaceAll("\\", "/").split("/").filter((s) => s.length > 0 && s !== ".");
}

function hasForbiddenDotGitSegment(relPath: string): boolean {
  return splitPathSegments(relPath).some((seg) => seg.toLowerCase() === ".git");
}

function validateRelativeInput(rawPath: string, allowEmpty: boolean): string {
  if (typeof rawPath !== "string") {
    throw new ReferenceToolError("INVALID_PATH", "Path must be a string");
  }
  if (rawPath.includes("\0")) {
    throw new ReferenceToolError("INVALID_PATH", "Path contains invalid NUL byte");
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    if (allowEmpty) return "";
    throw new ReferenceToolError("INVALID_PATH", "Path cannot be empty");
  }
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    throw new ReferenceToolError(
      "INVALID_PATH",
      "Path must be relative to the reference repository root",
    );
  }
  const rawSegments = trimmed.replaceAll("\\", "/").split("/");
  if (rawSegments.some((seg) => seg === "..")) {
    throw new ReferenceToolError(
      "PATH_TRAVERSAL",
      "Path may not contain parent traversal segments (..)",
    );
  }
  if (hasForbiddenDotGitSegment(trimmed)) {
    throw new ReferenceToolError(
      "FORBIDDEN_PATH",
      "Access to .git directory is blocked on reference repositories",
    );
  }
  return splitPathSegments(trimmed).join("/");
}

function resolveReferenceRoot(
  roots: readonly ReferenceRepoRoot[],
  repoTagOrId: string,
): ReferenceRepoRoot {
  if (roots.length === 0) {
    throw new ReferenceToolError(
      "NO_REFERENCE_REPOS",
      "No reference repositories are attached to this turn",
    );
  }
  const needle = typeof repoTagOrId === "string" ? repoTagOrId.trim() : "";
  if (!needle) {
    throw new ReferenceToolError(
      "INVALID_ARGUMENT",
      "repoTagOrId is required",
    );
  }
  const exactId = roots.find((r) => r.repositoryId === needle);
  if (exactId) return exactId;

  const lower = needle.toLowerCase();
  const tagMatches = roots.filter(
    (r) =>
      (typeof r.shortTag === "string" && r.shortTag.toLowerCase() === lower) ||
      (typeof r.name === "string" && r.name.toLowerCase() === lower) ||
      path.basename(r.rootPath).toLowerCase() === lower,
  );
  if (tagMatches.length === 1) {
    return tagMatches[0]!;
  }
  if (tagMatches.length > 1) {
    throw new ReferenceToolError(
      "AMBIGUOUS_REPO",
      `Multiple reference repositories match "${needle}". Specify repositoryId instead.`,
    );
  }
  const available = roots
    .map((r) => r.shortTag || r.name || r.repositoryId || path.basename(r.rootPath))
    .join(", ");
  throw new ReferenceToolError(
    "UNKNOWN_REPO",
    `Reference repository "${needle}" is not attached to this turn (available: ${available})`,
  );
}

function resolveAndVerifyReferenceRoot(
  root: ReferenceRepoRoot,
  grantedFolders: readonly string[],
): { readonly realRoot: string; readonly pin: PinnedDirectoryIdentity } {
  const realRoot = assertGrantedWorkingDir(root.rootPath, grantedFolders);
  const pin = root.pinnedIdentity
    ? verifyPinnedDirectoryIdentity(root.rootPath, root.pinnedIdentity)
    : pinDirectoryIdentity(root.rootPath);
  if (pin.realPath !== realRoot) {
    throw new ReferenceToolError(
      "ROOT_CHANGED",
      `Reference repository root changed unexpectedly: ${root.rootPath}`,
    );
  }
  return { realRoot, pin };
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new ReferenceToolError(
      "ABORTED",
      "Reference tool operation aborted",
    );
  }
}

function resolveContainedTarget(params: {
  readonly realRoot: string;
  readonly grantedFolders: readonly string[];
  readonly relPath: string;
  readonly expectType: "file" | "dir";
}): { readonly realTarget: string; readonly normalizedRel: string } {
  const { realRoot, grantedFolders, relPath, expectType } = params;
  const candidate = relPath ? path.resolve(realRoot, relPath) : realRoot;

  if (!fs.existsSync(candidate)) {
    throw new ReferenceToolError(
      "NOT_FOUND",
      `Path "${relPath || "."}" does not exist in reference repository`,
    );
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    throw new ReferenceToolError(
      "NOT_FOUND",
      `Cannot resolve path "${relPath || "."}" in reference repository`,
    );
  }

  if (!isPathContainedWithin(realTarget, realRoot)) {
    throw new ReferenceToolError(
      "SYMLINK_ESCAPE",
      `Path "${relPath}" escapes the reference repository root`,
    );
  }

  const realRel = path.relative(realRoot, realTarget);
  if (realRel && hasForbiddenDotGitSegment(realRel)) {
    throw new ReferenceToolError(
      "FORBIDDEN_PATH",
      "Access to .git directory is blocked on reference repositories",
    );
  }

  const stat = fs.statSync(realTarget);
  if (expectType === "dir" && !stat.isDirectory()) {
    throw new ReferenceToolError(
      "NOT_A_DIRECTORY",
      `Path "${relPath || "."}" is not a directory`,
    );
  }
  if (expectType === "file" && !stat.isFile()) {
    throw new ReferenceToolError(
      "NOT_A_FILE",
      `Path "${relPath}" is not a regular file`,
    );
  }

  // Re-verify workspace-scoped folder grant on resolved directory/parent before operation
  assertGrantedWorkingDir(
    stat.isDirectory() ? realTarget : path.dirname(realTarget),
    grantedFolders,
  );

  const normalizedRel = realRel
    ? realRel.split(path.sep).join("/")
    : "";
  return { realTarget, normalizedRel };
}

function isBinaryBuffer(buf: Buffer): boolean {
  const probeLen = Math.min(buf.byteLength, BINARY_PROBE_BYTES);
  for (let i = 0; i < probeLen; i++) {
    const byte = buf[i]!;
    if (byte === 0) return true;
  }
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    // Avoid failing on a split multi-byte UTF-8 sequence at the end of a bounded sample
    const sample =
      buf.byteLength <= BINARY_PROBE_BYTES
        ? buf
        : buf.subarray(0, adjustUtf8Boundary(buf, BINARY_PROBE_BYTES));
    decoder.decode(sample);
  } catch {
    return true;
  }
  return false;
}

function adjustUtf8Boundary(buf: Buffer, maxLen: number): number {
  let end = Math.min(buf.byteLength, maxLen);
  if (end === 0 || end >= buf.byteLength) return end;
  // Back off from any incomplete trailing UTF-8 sequence
  let back = end;
  while (back > 0 && (buf[back - 1]! & 0xc0) === 0x80) {
    back -= 1;
  }
  if (back > 0 && (buf[back - 1]! & 0x80) !== 0) {
    const lead = buf[back - 1]!;
    const expectedLen =
      (lead & 0xe0) === 0xc0
        ? 2
        : (lead & 0xf0) === 0xe0
          ? 3
          : (lead & 0xf8) === 0xf0
            ? 4
            : 1;
    if (back - 1 + expectedLen > end) {
      return back - 1;
    }
  }
  return end;
}

function shouldSkipSegment(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === ".git" || lower === "node_modules";
}

function compileGlobRegex(glob: string): RegExp {
  const normalized = glob.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  let regex = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 3;
        } else {
          regex += ".*";
          i += 2;
        }
      } else {
        regex += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      regex += "[^/]";
      i += 1;
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
      i += 1;
    } else {
      regex += ch;
      i += 1;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

export function refListFiles(
  args: Record<string, unknown>,
  ctx: ReferenceToolExecutionContext,
): {
  readonly repositoryId: string | null;
  readonly shortTag: string | null;
  readonly subpath: string;
  readonly entries: readonly {
    readonly path: string;
    readonly type: "file" | "dir";
    readonly size?: number;
  }[];
  readonly truncated: boolean;
} {
  assertNotAborted(ctx.signal);
  const root = resolveReferenceRoot(
    ctx.referenceRoots,
    String(args["repoTagOrId"] ?? ""),
  );
  const grantedFolders = ctx.getGrantedFolders();
  const { realRoot, pin } = resolveAndVerifyReferenceRoot(root, grantedFolders);

  const relSubpath =
    typeof args["subpath"] === "string"
      ? validateRelativeInput(args["subpath"], true)
      : "";
  const { realTarget: startDir, normalizedRel: resolvedSubpath } =
    resolveContainedTarget({
      realRoot,
      grantedFolders,
      relPath: relSubpath,
      expectType: "dir",
    });

  const rawMax =
    typeof args["maxEntries"] === "number" && Number.isFinite(args["maxEntries"])
      ? Math.floor(args["maxEntries"])
      : MAX_REF_LIST_ENTRIES;
  const maxEntries = Math.max(1, Math.min(MAX_REF_LIST_ENTRIES, rawMax));
  const maxVisited = ctx.maxVisitedEntries ?? MAX_REF_VISITED_ENTRIES;
  const maxDurationMs = ctx.maxDurationMs ?? MAX_REF_WORK_MS;
  const startedAt = Date.now();
  let visitedCount = 0;

  const entries: Array<{
    readonly path: string;
    readonly type: "file" | "dir";
    readonly size?: number;
  }> = [];
  let truncated = false;
  const visitedRealDirs = new Set<string>([startDir]);
  const queue: Array<{ readonly dirPath: string; readonly relPrefix: string }> = [
    { dirPath: startDir, relPrefix: resolvedSubpath },
  ];

  while (queue.length > 0 && !truncated) {
    assertNotAborted(ctx.signal);
    if (Date.now() - startedAt >= maxDurationMs) {
      truncated = true;
      break;
    }
    const current = queue.shift()!;
    let dirItems: fs.Dirent[];
    try {
      dirItems = fs.readdirSync(current.dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    dirItems.sort((a, b) => a.name.localeCompare(b.name));

    for (const item of dirItems) {
      assertNotAborted(ctx.signal);
      if (visitedCount >= maxVisited || Date.now() - startedAt >= maxDurationMs) {
        truncated = true;
        break;
      }
      visitedCount += 1;
      if (shouldSkipSegment(item.name)) continue;

      const candidate = path.join(current.dirPath, item.name);
      const itemRel = current.relPrefix
        ? `${current.relPrefix}/${item.name}`
        : item.name;

      let realItem: string;
      let stat: fs.Stats;
      try {
        realItem = fs.realpathSync(candidate);
        if (!isPathContainedWithin(realItem, realRoot)) {
          continue;
        }
        const realRel = path.relative(realRoot, realItem);
        if (realRel && hasForbiddenDotGitSegment(realRel)) {
          continue;
        }
        stat = fs.statSync(realItem);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        if (entries.length >= maxEntries) {
          truncated = true;
          break;
        }
        entries.push({ path: itemRel, type: "dir" });
        if (!visitedRealDirs.has(realItem)) {
          visitedRealDirs.add(realItem);
          queue.push({ dirPath: realItem, relPrefix: itemRel });
        }
      } else if (stat.isFile()) {
        if (entries.length >= maxEntries) {
          truncated = true;
          break;
        }
        entries.push({ path: itemRel, type: "file", size: stat.size });
      }
    }
  }

  assertNotAborted(ctx.signal);
  verifyPinnedDirectoryIdentity(root.rootPath, pin);
  assertGrantedWorkingDir(root.rootPath, ctx.getGrantedFolders());

  return {
    repositoryId: root.repositoryId,
    shortTag: root.shortTag ?? null,
    subpath: resolvedSubpath,
    entries,
    truncated,
  };
}

function openRegularFileNoFollow(
  realTarget: string,
  relLabel: string,
): { readonly fd: number; readonly stat: fs.Stats } {
  const preOpenStat = fs.lstatSync(realTarget);
  if (preOpenStat.isSymbolicLink() || !preOpenStat.isFile()) {
    throw new ReferenceToolError(
      preOpenStat.isSymbolicLink() ? "SYMLINK_ESCAPE" : "NOT_A_FILE",
      `Reference path is not a regular non-symlink file: ${relLabel}`,
    );
  }
  const noFollow =
    typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  const fd = fs.openSync(realTarget, fs.constants.O_RDONLY | noFollow);
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.dev !== preOpenStat.dev ||
      stat.ino !== preOpenStat.ino
    ) {
      throw new ReferenceToolError(
        "SYMLINK_ESCAPE",
        `Reference file identity changed during open: ${relLabel}`,
      );
    }
    return { fd, stat };
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

export function refReadFile(
  args: Record<string, unknown>,
  ctx: ReferenceToolExecutionContext,
): {
  readonly repositoryId: string | null;
  readonly shortTag: string | null;
  readonly path: string;
  readonly content: string;
  readonly byteLength: number;
  readonly totalBytes: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly truncated: boolean;
} {
  assertNotAborted(ctx.signal);
  const root = resolveReferenceRoot(
    ctx.referenceRoots,
    String(args["repoTagOrId"] ?? ""),
  );
  const grantedFolders = ctx.getGrantedFolders();
  const { realRoot, pin } = resolveAndVerifyReferenceRoot(root, grantedFolders);

  const relPath = validateRelativeInput(
    String(args["relativePath"] ?? ""),
    false,
  );
  const { realTarget, normalizedRel } = resolveContainedTarget({
    realRoot,
    grantedFolders,
    relPath,
    expectType: "file",
  });

  const hasStartLine =
    typeof args["startLine"] === "number" && Number.isFinite(args["startLine"]);
  const hasEndLine =
    typeof args["endLine"] === "number" && Number.isFinite(args["endLine"]);
  const startLine = hasStartLine
    ? Math.max(1, Math.floor(args["startLine"] as number))
    : 1;
  const requestedEndLine = hasEndLine
    ? Math.max(startLine, Math.floor(args["endLine"] as number))
    : null;

  const { fd, stat } = openRegularFileNoFollow(realTarget, normalizedRel);
  try {
    const totalBytes = stat.size;
    const verifyAfterRead = () => {
      assertNotAborted(ctx.signal);
      verifyPinnedDirectoryIdentity(root.rootPath, pin);
      assertGrantedWorkingDir(root.rootPath, ctx.getGrantedFolders());
    };
    if (totalBytes === 0) {
      verifyAfterRead();
      return {
        repositoryId: root.repositoryId,
        shortTag: root.shortTag ?? null,
        path: normalizedRel,
        content: "",
        byteLength: 0,
        totalBytes: 0,
        startLine: 1,
        endLine: 0,
        truncated: false,
      };
    }

    if (!hasStartLine && !hasEndLine) {
      const readLen = Math.min(totalBytes, MAX_REF_READ_BYTES);
      const buf = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
      const slice = buf.subarray(0, bytesRead);
      if (isBinaryBuffer(slice)) {
        throw new ReferenceToolError(
          "BINARY_FILE",
          `Cannot read binary file "${normalizedRel}"`,
        );
      }
      const safeEnd = adjustUtf8Boundary(slice, MAX_REF_READ_BYTES);
      const cleanBuf = slice.subarray(0, safeEnd);
      const content = cleanBuf.toString("utf8");
      const lineCount = content.length === 0 ? 0 : content.split("\n").length;
      verifyAfterRead();
      return {
        repositoryId: root.repositoryId,
        shortTag: root.shortTag ?? null,
        path: normalizedRel,
        content,
        byteLength: cleanBuf.byteLength,
        totalBytes,
        startLine: 1,
        endLine: lineCount,
        truncated: totalBytes > cleanBuf.byteLength,
      };
    }

    // Line-ranged read: probe header first for binary check, then stream chunks cleanly
    const probeBuf = Buffer.allocUnsafe(Math.min(totalBytes, BINARY_PROBE_BYTES));
    const probeRead = fs.readSync(fd, probeBuf, 0, probeBuf.byteLength, 0);
    if (isBinaryBuffer(probeBuf.subarray(0, probeRead))) {
      throw new ReferenceToolError(
        "BINARY_FILE",
        `Cannot read binary file "${normalizedRel}"`,
      );
    }
    if (totalBytes > MAX_SEARCH_FILE_BYTES) {
      throw new ReferenceToolError(
        "FILE_TOO_LARGE",
        `File "${normalizedRel}" (${totalBytes} bytes) exceeds bounded line-slice limit (${MAX_SEARCH_FILE_BYTES} bytes)`,
      );
    }

    const fullBuf = Buffer.allocUnsafe(totalBytes);
    let offset = 0;
    while (offset < totalBytes) {
      assertNotAborted(ctx.signal);
      const n = fs.readSync(fd, fullBuf, offset, totalBytes - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const readBuf = fullBuf.subarray(0, offset);
    if (isBinaryBuffer(readBuf)) {
      throw new ReferenceToolError(
        "BINARY_FILE",
        `Cannot read binary file "${normalizedRel}"`,
      );
    }

    const lines = readBuf.toString("utf8").split(/\r?\n/);
    const effectiveEnd =
      requestedEndLine !== null
        ? Math.min(lines.length, requestedEndLine)
        : lines.length;
    if (startLine > lines.length) {
      verifyAfterRead();
      return {
        repositoryId: root.repositoryId,
        shortTag: root.shortTag ?? null,
        path: normalizedRel,
        content: "",
        byteLength: 0,
        totalBytes,
        startLine,
        endLine: startLine - 1,
        truncated: false,
      };
    }

    const selectedLines = lines.slice(startLine - 1, effectiveEnd);
    let joined = selectedLines.join("\n");
    let joinedBuf = Buffer.from(joined, "utf8");
    let truncated = effectiveEnd < lines.length;
    let actualEndLine = effectiveEnd;

    if (joinedBuf.byteLength > MAX_REF_READ_BYTES) {
      truncated = true;
      const safeEnd = adjustUtf8Boundary(joinedBuf, MAX_REF_READ_BYTES);
      joined = joinedBuf.subarray(0, safeEnd).toString("utf8");
      joinedBuf = Buffer.from(joined, "utf8");
      actualEndLine =
        startLine + Math.max(0, joined.split("\n").length - 1);
    }

    verifyAfterRead();
    return {
      repositoryId: root.repositoryId,
      shortTag: root.shortTag ?? null,
      path: normalizedRel,
      content: joined,
      byteLength: joinedBuf.byteLength,
      totalBytes,
      startLine,
      endLine: actualEndLine,
      truncated,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function refSearch(
  args: Record<string, unknown>,
  ctx: ReferenceToolExecutionContext,
): {
  readonly query: string;
  readonly hits: readonly {
    readonly repositoryId: string | null;
    readonly shortTag: string | null;
    readonly path: string;
    readonly line: number;
    readonly text: string;
  }[];
  readonly truncated: boolean;
} {
  assertNotAborted(ctx.signal);
  const rawQuery = args["query"];
  if (
    typeof rawQuery !== "string" ||
    rawQuery.includes("\0") ||
    rawQuery.trim().length === 0
  ) {
    throw new ReferenceToolError(
      "INVALID_ARGUMENT",
      "Search query must be a non-empty string",
    );
  }
  const query = rawQuery;
  const rawMax =
    typeof args["maxResults"] === "number" &&
    Number.isFinite(args["maxResults"])
      ? Math.floor(args["maxResults"])
      : MAX_REF_SEARCH_HITS;
  const maxResults = Math.max(1, Math.min(MAX_REF_SEARCH_HITS, rawMax));
  const maxVisited = ctx.maxVisitedEntries ?? MAX_REF_VISITED_ENTRIES;
  const maxScannedBytes = ctx.maxScannedBytes ?? MAX_REF_SEARCH_TOTAL_BYTES;
  const maxDurationMs = ctx.maxDurationMs ?? MAX_REF_WORK_MS;
  const startedAt = Date.now();
  let visitedCount = 0;
  let scannedBytes = 0;

  const pathGlob =
    typeof args["pathGlob"] === "string" && args["pathGlob"].trim()
      ? args["pathGlob"].trim()
      : null;
  if (pathGlob && pathGlob.includes("\0")) {
    throw new ReferenceToolError("INVALID_PATH", "pathGlob contains NUL byte");
  }
  const globRegex = pathGlob ? compileGlobRegex(pathGlob) : null;

  const targetRoots: ReferenceRepoRoot[] =
    typeof args["repoTagOrId"] === "string" && args["repoTagOrId"].trim()
      ? [resolveReferenceRoot(ctx.referenceRoots, args["repoTagOrId"])]
      : [...ctx.referenceRoots];

  if (targetRoots.length === 0) {
    throw new ReferenceToolError(
      "NO_REFERENCE_REPOS",
      "No reference repositories are attached to this turn",
    );
  }

  const grantedFolders = ctx.getGrantedFolders();
  const hits: Array<{
    readonly repositoryId: string | null;
    readonly shortTag: string | null;
    readonly path: string;
    readonly line: number;
    readonly text: string;
  }> = [];
  let truncated = false;
  const verifiedPins: Array<{
    readonly rootPath: string;
    readonly pin: PinnedDirectoryIdentity;
  }> = [];

  for (const root of targetRoots) {
    assertNotAborted(ctx.signal);
    if (truncated) break;
    if (Date.now() - startedAt >= maxDurationMs) {
      truncated = true;
      break;
    }
    const { realRoot, pin } = resolveAndVerifyReferenceRoot(root, grantedFolders);
    verifiedPins.push({ rootPath: root.rootPath, pin });
    const visitedRealDirs = new Set<string>([realRoot]);
    const queue: Array<{ readonly dirPath: string; readonly relPrefix: string }> = [
      { dirPath: realRoot, relPrefix: "" },
    ];

    while (queue.length > 0 && !truncated) {
      assertNotAborted(ctx.signal);
      if (Date.now() - startedAt >= maxDurationMs) {
        truncated = true;
        break;
      }
      const current = queue.shift()!;
      let dirItems: fs.Dirent[];
      try {
        dirItems = fs.readdirSync(current.dirPath, { withFileTypes: true });
      } catch {
        continue;
      }
      dirItems.sort((a, b) => a.name.localeCompare(b.name));

      for (const item of dirItems) {
        assertNotAborted(ctx.signal);
        if (truncated) break;
        if (
          visitedCount >= maxVisited ||
          scannedBytes >= maxScannedBytes ||
          Date.now() - startedAt >= maxDurationMs
        ) {
          truncated = true;
          break;
        }
        visitedCount += 1;
        if (shouldSkipSegment(item.name)) continue;

        const candidate = path.join(current.dirPath, item.name);
        const itemRel = current.relPrefix
          ? `${current.relPrefix}/${item.name}`
          : item.name;

        let realItem: string;
        let stat: fs.Stats;
        try {
          realItem = fs.realpathSync(candidate);
          if (!isPathContainedWithin(realItem, realRoot)) {
            continue;
          }
          const realRel = path.relative(realRoot, realItem);
          if (realRel && hasForbiddenDotGitSegment(realRel)) {
            continue;
          }
          stat = fs.statSync(realItem);
        } catch {
          continue;
        }

        if (stat.isDirectory()) {
          if (!visitedRealDirs.has(realItem)) {
            visitedRealDirs.add(realItem);
            queue.push({ dirPath: realItem, relPrefix: itemRel });
          }
          continue;
        }

        if (!stat.isFile()) continue;
        if (stat.size === 0 || stat.size > MAX_SEARCH_FILE_BYTES) continue;
        if (globRegex && !globRegex.test(itemRel)) continue;
        if (scannedBytes + stat.size > maxScannedBytes) {
          truncated = true;
          break;
        }

        // Re-verify grant membership and root pin before opening with O_NOFOLLOW + fstat identity check
        let buf: Buffer;
        try {
          assertGrantedWorkingDir(path.dirname(realItem), grantedFolders);
          verifyPinnedDirectoryIdentity(root.rootPath, pin);
          const { fd, stat: openedStat } = openRegularFileNoFollow(realItem, itemRel);
          try {
            if (openedStat.size === 0 || openedStat.size > MAX_SEARCH_FILE_BYTES) {
              continue;
            }
            buf = fs.readFileSync(fd);
          } finally {
            fs.closeSync(fd);
          }
        } catch (err) {
          if (err instanceof ReferenceToolError && err.code === "ABORTED") {
            throw err;
          }
          if (
            err instanceof PolicyError &&
            (err.code === "ROOT_CHANGED" || err.code === "SYMLINK_ESCAPE")
          ) {
            throw err;
          }
          continue;
        }
        scannedBytes += buf.byteLength;
        if (isBinaryBuffer(buf)) continue;

        const lines = buf.toString("utf8").split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx++) {
          const lineText = lines[idx]!;
          if (lineText.includes(query)) {
            if (hits.length >= maxResults) {
              truncated = true;
              break;
            }
            hits.push({
              repositoryId: root.repositoryId,
              shortTag: root.shortTag ?? null,
              path: itemRel,
              line: idx + 1,
              text:
                lineText.length > 400
                  ? `${lineText.slice(0, 400)}…`
                  : lineText,
            });
          }
        }
      }
    }
  }

  assertNotAborted(ctx.signal);
  const currentGrants = ctx.getGrantedFolders();
  for (const vp of verifiedPins) {
    verifyPinnedDirectoryIdentity(vp.rootPath, vp.pin);
    assertGrantedWorkingDir(vp.rootPath, currentGrants);
  }

  return {
    query,
    hits,
    truncated,
  };
}

export function executeReferenceTool(
  toolName: ReferenceToolName,
  args: Record<string, unknown>,
  ctx: ReferenceToolExecutionContext,
): {
  readonly isError?: boolean;
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly structuredContent?: Record<string, unknown>;
} {
  try {
    let result: Record<string, unknown>;
    switch (toolName) {
      case "oe_ref_list_files":
        result = refListFiles(args, ctx) as unknown as Record<string, unknown>;
        break;
      case "oe_ref_read_file":
        result = refReadFile(args, ctx) as unknown as Record<string, unknown>;
        break;
      case "oe_ref_search":
        result = refSearch(args, ctx) as unknown as Record<string, unknown>;
        break;
    }
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
    };
  } catch (err) {
    const prefix =
      err instanceof ReferenceToolError || err instanceof PolicyError
        ? `${err.code}: `
        : "REF_TOOL_ERROR: ";
    const message = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: "text", text: `${prefix}${message}` }],
    };
  }
}

async function refListFilesAsync(
  args: Record<string, unknown>,
  ctx: ReferenceToolExecutionContext,
): Promise<ReturnType<typeof refListFiles>> {
  assertNotAborted(ctx.signal);
  const rawSubpath = typeof args["subpath"] === "string" ? args["subpath"] : "";
  const relSubpath = validateRelativeInput(rawSubpath, true);
  const root = resolveReferenceRoot(
    ctx.referenceRoots,
    typeof args["repoTagOrId"] === "string" ? args["repoTagOrId"] : "",
  );
  const grantedFolders = ctx.getGrantedFolders();
  const { realRoot, pin } = resolveAndVerifyReferenceRoot(root, grantedFolders);
  const { realTarget: startDir, normalizedRel: resolvedSubpath } =
    resolveContainedTarget({
      realRoot,
      grantedFolders,
      relPath: relSubpath,
      expectType: "dir",
    });

  const rawMax =
    typeof args["maxEntries"] === "number" && Number.isFinite(args["maxEntries"])
      ? Math.floor(args["maxEntries"])
      : MAX_REF_LIST_ENTRIES;
  const maxEntries = Math.max(1, Math.min(MAX_REF_LIST_ENTRIES, rawMax));
  const maxVisited = ctx.maxVisitedEntries ?? MAX_REF_VISITED_ENTRIES;
  const maxDurationMs = ctx.maxDurationMs ?? MAX_REF_WORK_MS;
  const startedAt = Date.now();
  let visitedCount = 0;

  const entries: Array<{
    readonly path: string;
    readonly type: "file" | "dir";
    readonly size?: number;
  }> = [];
  let truncated = false;
  const visitedRealDirs = new Set<string>([startDir]);
  const queue: Array<{ readonly dirPath: string; readonly relPrefix: string }> = [
    { dirPath: startDir, relPrefix: resolvedSubpath },
  ];

  while (queue.length > 0 && !truncated) {
    assertNotAborted(ctx.signal);
    if (Date.now() - startedAt >= maxDurationMs) {
      truncated = true;
      break;
    }
    const current = queue.shift()!;
    let dirItems: fs.Dirent[];
    try {
      dirItems = fs.readdirSync(current.dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    dirItems.sort((a, b) => a.name.localeCompare(b.name));

    for (const item of dirItems) {
      assertNotAborted(ctx.signal);
      if (visitedCount > 0 && visitedCount % 64 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        assertNotAborted(ctx.signal);
      }
      if (visitedCount >= maxVisited || Date.now() - startedAt >= maxDurationMs) {
        truncated = true;
        break;
      }
      visitedCount += 1;
      if (shouldSkipSegment(item.name)) continue;

      const candidate = path.join(current.dirPath, item.name);
      const itemRel = current.relPrefix
        ? `${current.relPrefix}/${item.name}`
        : item.name;

      let realItem: string;
      let stat: fs.Stats;
      try {
        realItem = fs.realpathSync(candidate);
        if (!isPathContainedWithin(realItem, realRoot)) continue;
        const realRel = path.relative(realRoot, realItem);
        if (realRel && hasForbiddenDotGitSegment(realRel)) continue;
        stat = fs.statSync(realItem);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        if (entries.length >= maxEntries) {
          truncated = true;
          break;
        }
        entries.push({ path: itemRel, type: "dir" });
        if (!visitedRealDirs.has(realItem)) {
          visitedRealDirs.add(realItem);
          queue.push({ dirPath: realItem, relPrefix: itemRel });
        }
      } else if (stat.isFile()) {
        if (entries.length >= maxEntries) {
          truncated = true;
          break;
        }
        entries.push({ path: itemRel, type: "file", size: stat.size });
      }
    }
  }

  assertNotAborted(ctx.signal);
  verifyPinnedDirectoryIdentity(root.rootPath, pin);
  assertGrantedWorkingDir(root.rootPath, ctx.getGrantedFolders());

  return {
    repositoryId: root.repositoryId,
    shortTag: root.shortTag ?? null,
    subpath: resolvedSubpath,
    entries,
    truncated,
  };
}

async function refSearchAsync(
  args: Record<string, unknown>,
  ctx: ReferenceToolExecutionContext,
): Promise<ReturnType<typeof refSearch>> {
  assertNotAborted(ctx.signal);
  const rawQuery = args["query"];
  if (
    typeof rawQuery !== "string" ||
    rawQuery.includes("\0") ||
    rawQuery.trim().length === 0
  ) {
    throw new ReferenceToolError(
      "INVALID_ARGUMENT",
      "Search query must be a non-empty string",
    );
  }
  const query = rawQuery;
  const rawMax =
    typeof args["maxResults"] === "number" &&
    Number.isFinite(args["maxResults"])
      ? Math.floor(args["maxResults"])
      : MAX_REF_SEARCH_HITS;
  const maxResults = Math.max(1, Math.min(MAX_REF_SEARCH_HITS, rawMax));
  const maxVisited = ctx.maxVisitedEntries ?? MAX_REF_VISITED_ENTRIES;
  const maxScannedBytes = ctx.maxScannedBytes ?? MAX_REF_SEARCH_TOTAL_BYTES;
  const maxDurationMs = ctx.maxDurationMs ?? MAX_REF_WORK_MS;
  const startedAt = Date.now();
  let visitedCount = 0;
  let scannedBytes = 0;

  const pathGlob =
    typeof args["pathGlob"] === "string" && args["pathGlob"].trim()
      ? args["pathGlob"].trim()
      : null;
  if (pathGlob && pathGlob.includes("\0")) {
    throw new ReferenceToolError("INVALID_PATH", "pathGlob contains NUL byte");
  }
  const globRegex = pathGlob ? compileGlobRegex(pathGlob) : null;

  const targetRoots: ReferenceRepoRoot[] =
    typeof args["repoTagOrId"] === "string" && args["repoTagOrId"].trim()
      ? [resolveReferenceRoot(ctx.referenceRoots, args["repoTagOrId"])]
      : [...ctx.referenceRoots];

  if (targetRoots.length === 0) {
    throw new ReferenceToolError(
      "NO_REFERENCE_REPOS",
      "No reference repositories are attached to this turn",
    );
  }

  const grantedFolders = ctx.getGrantedFolders();
  const hits: Array<{
    readonly repositoryId: string | null;
    readonly shortTag: string | null;
    readonly path: string;
    readonly line: number;
    readonly text: string;
  }> = [];
  let truncated = false;
  const verifiedPins: Array<{
    readonly rootPath: string;
    readonly pin: PinnedDirectoryIdentity;
  }> = [];

  for (const root of targetRoots) {
    assertNotAborted(ctx.signal);
    if (truncated) break;
    if (Date.now() - startedAt >= maxDurationMs) {
      truncated = true;
      break;
    }
    const { realRoot, pin } = resolveAndVerifyReferenceRoot(root, grantedFolders);
    verifiedPins.push({ rootPath: root.rootPath, pin });
    const visitedRealDirs = new Set<string>([realRoot]);
    const queue: Array<{ readonly dirPath: string; readonly relPrefix: string }> = [
      { dirPath: realRoot, relPrefix: "" },
    ];

    while (queue.length > 0 && !truncated) {
      assertNotAborted(ctx.signal);
      if (Date.now() - startedAt >= maxDurationMs) {
        truncated = true;
        break;
      }
      const current = queue.shift()!;
      let dirItems: fs.Dirent[];
      try {
        dirItems = fs.readdirSync(current.dirPath, { withFileTypes: true });
      } catch {
        continue;
      }
      dirItems.sort((a, b) => a.name.localeCompare(b.name));

      for (const item of dirItems) {
        assertNotAborted(ctx.signal);
        if (visitedCount > 0 && visitedCount % 64 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          assertNotAborted(ctx.signal);
        }
        if (truncated) break;
        if (
          visitedCount >= maxVisited ||
          scannedBytes >= maxScannedBytes ||
          Date.now() - startedAt >= maxDurationMs
        ) {
          truncated = true;
          break;
        }
        visitedCount += 1;
        if (shouldSkipSegment(item.name)) continue;

        const candidate = path.join(current.dirPath, item.name);
        const itemRel = current.relPrefix
          ? `${current.relPrefix}/${item.name}`
          : item.name;

        let realItem: string;
        let stat: fs.Stats;
        try {
          realItem = fs.realpathSync(candidate);
          if (!isPathContainedWithin(realItem, realRoot)) continue;
          const realRel = path.relative(realRoot, realItem);
          if (realRel && hasForbiddenDotGitSegment(realRel)) continue;
          stat = fs.statSync(realItem);
        } catch {
          continue;
        }

        if (stat.isDirectory()) {
          if (!visitedRealDirs.has(realItem)) {
            visitedRealDirs.add(realItem);
            queue.push({ dirPath: realItem, relPrefix: itemRel });
          }
          continue;
        }

        if (!stat.isFile()) continue;
        if (stat.size === 0 || stat.size > MAX_SEARCH_FILE_BYTES) continue;
        if (globRegex && !globRegex.test(itemRel)) continue;
        if (scannedBytes + stat.size > maxScannedBytes) {
          truncated = true;
          break;
        }

        let buf: Buffer;
        try {
          assertGrantedWorkingDir(path.dirname(realItem), grantedFolders);
          verifyPinnedDirectoryIdentity(root.rootPath, pin);
          const { fd, stat: openedStat } = openRegularFileNoFollow(realItem, itemRel);
          try {
            if (openedStat.size === 0 || openedStat.size > MAX_SEARCH_FILE_BYTES) {
              continue;
            }
            buf = fs.readFileSync(fd);
          } finally {
            fs.closeSync(fd);
          }
        } catch (err) {
          if (err instanceof ReferenceToolError && err.code === "ABORTED") throw err;
          if (
            err instanceof PolicyError &&
            (err.code === "ROOT_CHANGED" || err.code === "SYMLINK_ESCAPE")
          ) {
            throw err;
          }
          continue;
        }
        scannedBytes += buf.byteLength;
        if (isBinaryBuffer(buf)) continue;

        const lines = buf.toString("utf8").split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx++) {
          const lineText = lines[idx]!;
          if (lineText.includes(query)) {
            if (hits.length >= maxResults) {
              truncated = true;
              break;
            }
            hits.push({
              repositoryId: root.repositoryId,
              shortTag: root.shortTag ?? null,
              path: itemRel,
              line: idx + 1,
              text:
                lineText.length > 400
                  ? `${lineText.slice(0, 400)}…`
                  : lineText,
            });
          }
        }
      }
    }
  }

  assertNotAborted(ctx.signal);
  const currentGrants = ctx.getGrantedFolders();
  for (const vp of verifiedPins) {
    verifyPinnedDirectoryIdentity(vp.rootPath, vp.pin);
    assertGrantedWorkingDir(vp.rootPath, currentGrants);
  }

  return {
    query,
    hits,
    truncated,
  };
}

export async function executeReferenceToolAsync(
  toolName: ReferenceToolName,
  args: Record<string, unknown>,
  ctx: ReferenceToolExecutionContext,
): Promise<{
  readonly isError?: boolean;
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly structuredContent?: Record<string, unknown>;
}> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  try {
    let result: Record<string, unknown>;
    switch (toolName) {
      case "oe_ref_list_files":
        result = (await refListFilesAsync(args, ctx)) as unknown as Record<string, unknown>;
        break;
      case "oe_ref_read_file":
        result = refReadFile(args, ctx) as unknown as Record<string, unknown>;
        break;
      case "oe_ref_search":
        result = (await refSearchAsync(args, ctx)) as unknown as Record<string, unknown>;
        break;
    }
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
    };
  } catch (err) {
    const prefix =
      err instanceof ReferenceToolError || err instanceof PolicyError
        ? `${err.code}: `
        : "REF_TOOL_ERROR: ";
    const message = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: "text", text: `${prefix}${message}` }],
    };
  }
}
