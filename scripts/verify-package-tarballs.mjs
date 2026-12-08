// Pack every publishable platform package with `pnpm pack` and check that the
// tarball is complete: every `exports` target, every relative import of a
// shipped source file, every Drizzle migration journal and its SQL, and the
// license files. Workspace links hide these omissions; a tarball does not.
//
//   node scripts/verify-package-tarballs.mjs [--keep <directory>]
//
// `--keep` writes the verified tarballs to <directory> (which must not exist)
// so they can be installed elsewhere with `file:` references.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const publishable = ["packages", "modules"];
const repositoryUrl =
  "git+https://github.com/OwnEverythingAI/owneverything.git";

export function publishablePackages(root = repository) {
  return publishable.flatMap((group) =>
    readdirSync(join(root, group))
      .sort()
      .filter((name) => existsSync(join(root, group, name, "package.json")))
      .map((name) => ({
        directory: join(root, group, name),
        path: `${group}/${name}`,
        pkg: JSON.parse(
          readFileSync(join(root, group, name, "package.json"), "utf8"),
        ),
      })),
  );
}

function walk(directory) {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

function exportTargets(value) {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object")
    return Object.values(value).flatMap(exportTargets);
  return [];
}

// Relative specifiers that appear in shipped source but resolve in the
// installation, not the package: generated customer files and doc examples.
const installationRelative = {
  "@owneverything/host": {
    "src/cli/api-snapshot.ts": ["../plugin-api.json"],
    "src/cli/plugin-manifest.ts": [
      "../src/composition/server.ts",
      "../src/composition/plugins.server.ts",
    ],
  },
};

const importPattern =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|new URL\(\s*)(["'])(\.{1,2}\/[^"']*)\1/g;

function checkPackage({ directory, path, pkg }, destination) {
  const problems = [];
  const fail = (message) => problems.push(`${pkg.name}: ${message}`);
  if (pkg.private) fail("is private");
  if (pkg.publishConfig?.access !== "public")
    fail('publishConfig.access must be "public"');
  if (pkg.license !== "Apache-2.0") fail("license must be Apache-2.0");
  if (
    pkg.repository?.url !== repositoryUrl ||
    pkg.repository?.directory !== path
  )
    fail(`repository must point at ${repositoryUrl} directory ${path}`);
  for (const legal of ["LICENSE", "NOTICE"])
    if (
      !existsSync(join(directory, legal)) ||
      !readFileSync(join(directory, legal)).equals(
        readFileSync(join(repository, legal)),
      )
    )
      fail(`${legal} must be a copy of the repository root ${legal}`);

  execFileSync("pnpm", ["pack", "--pack-destination", destination], {
    cwd: directory,
    stdio: "pipe",
  });
  const filename = `${pkg.name.replace(/^@/, "").replaceAll("/", "-")}-${pkg.version}.tgz`;
  const tarball = join(destination, filename);
  if (!existsSync(tarball)) {
    fail(`pnpm pack did not produce ${filename}`);
    return problems;
  }
  const extracted = mkdtempSync(join(tmpdir(), "owneverything-unpack-"));
  try {
    execFileSync("tar", ["-xzf", tarball, "-C", extracted]);
    const root = join(extracted, "package");
    const shipped = new Set(
      walk(root).map((file) => relative(root, file).split("\\").join("/")),
    );
    const has = (file) => shipped.has(posix.normalize(file));

    const packed = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    for (const kind of [
      "dependencies",
      "peerDependencies",
      "optionalDependencies",
    ])
      for (const [name, range] of Object.entries(packed[kind] ?? {}))
        if (String(range).startsWith("workspace:"))
          fail(`packed ${kind}.${name} still uses ${range}`);

    for (const required of ["package.json", "README.md", "LICENSE", "NOTICE"])
      if (!has(required)) fail(`tarball is missing ${required}`);

    for (const target of exportTargets(pkg.exports))
      if (!has(target)) fail(`tarball is missing export target ${target}`);

    for (const file of shipped) {
      if (/\.test\.tsx?$/.test(file)) fail(`tarball ships test file ${file}`);
      if (!/\.(m?[jt]sx?)$/.test(file)) continue;
      const source = readFileSync(join(root, file), "utf8");
      for (const [, , specifier] of source.matchAll(importPattern)) {
        const target = posix.join(
          posix.dirname(file),
          specifier.replace(/[?#].*$/, ""),
        );
        if (installationRelative[pkg.name]?.[file]?.includes(specifier))
          continue;
        const candidates = [
          target,
          `${target}.ts`,
          `${target}.tsx`,
          `${target}/index.ts`,
        ];
        const directory = posix.normalize(target).replace(/\/$/, "") + "/";
        if (
          !candidates.some((candidate) => has(candidate)) &&
          ![...shipped].some((shippedFile) => shippedFile.startsWith(directory))
        )
          fail(`${file} references ${specifier}, which is not in the tarball`);
      }
    }

    const migrations = join(directory, "drizzle");
    if (existsSync(migrations)) {
      const journal = "drizzle/meta/_journal.json";
      if (!has(journal)) fail(`tarball is missing ${journal}`);
      else {
        const { entries } = JSON.parse(
          readFileSync(join(root, journal), "utf8"),
        );
        for (const { tag } of entries)
          if (!has(`drizzle/${tag}.sql`))
            fail(`tarball is missing migration drizzle/${tag}.sql`);
      }
      for (const file of walk(migrations)) {
        const local = relative(directory, file).split("\\").join("/");
        if (!has(local)) fail(`tarball is missing ${local}`);
      }
    }
  } finally {
    rmSync(extracted, { recursive: true, force: true });
  }
  return problems;
}

export function verifyPackageTarballs({ keep } = {}) {
  if (keep && existsSync(keep))
    throw new Error(`Tarball destination already exists: ${keep}`);
  const destination = keep
    ? (mkdirSync(keep, { recursive: true }), keep)
    : mkdtempSync(join(tmpdir(), "owneverything-tarballs-"));
  try {
    const packages = publishablePackages();
    const problems = packages.flatMap((entry) =>
      checkPackage(entry, destination),
    );
    if (problems.length)
      throw new Error(`Package tarballs are incomplete:\n- ${problems.join("\n- ")}`);
    console.log(
      `Verified ${packages.length} package tarballs${keep ? ` in ${keep}` : ""}.`,
    );
    return destination;
  } finally {
    if (!keep) rmSync(destination, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [flag, keep, ...extra] = process.argv.slice(2);
  if (extra.length || (flag !== undefined && (flag !== "--keep" || !keep)))
    throw new Error(
      "Usage: node scripts/verify-package-tarballs.mjs [--keep <directory>]",
    );
  verifyPackageTarballs({ keep: keep ? resolve(keep) : undefined });
}
