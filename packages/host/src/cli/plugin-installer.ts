import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  PluginPackages,
  generatePluginComposition,
  pluginCheckSource,
} from "./plugin-manifest.ts";

const exec = promisify(execFile);
const excluded = new Set([
  "node_modules",
  ".git",
  ".output",
  ".nitro",
  ".tanstack",
  ".tmp",
  "dist",
  "test-results",
  "playwright-report",
]);

async function command(program: string, args: string[], cwd: string) {
  const { stdout, stderr } = await exec(program, args, {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
    // Do not pass the platform's database/auth configuration to build commands.
    env: Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          !/^(DATABASE_URL|OWNEVERYTHING_|AUTH_|BETTER_AUTH_)/.test(key),
      ),
    ),
  });
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
}

/** Prepare a separate deployable app. Failures remove only the newly created candidate. */
export async function preparePluginInstallation(
  root: string,
  destination: string,
) {
  root = await realpath(resolve(root));
  destination = resolve(destination);
  // Resolve the parent too: a symlink must not hide an output within the source.
  destination = join(
    await realpath(dirname(destination)),
    basename(destination),
  );
  if (destination === root || destination.startsWith(root + sep))
    throw new Error("Candidate must be outside the source installation");
  const manifest = PluginPackages.parse(
    JSON.parse(await readFile(join(root, "plugins.json"), "utf8")),
  );
  for (const entry of manifest.plugins) {
    const archive = await realpath(join(root, entry.archive));
    if (!archive.startsWith(root + sep))
      throw new Error("Plugin archive must be inside the installation");
    const hash = createHash("sha256")
      .update(await readFile(archive))
      .digest("hex");
    if (hash !== entry.sha256)
      throw new Error(`Plugin checksum mismatch: ${entry.package}`);
    const { stdout } = await exec(
      "tar",
      ["-xOf", archive, "package/package.json"],
      { maxBuffer: 1024 * 1024 },
    );
    const pkg = JSON.parse(stdout);
    if (pkg.name !== entry.package || pkg.version !== entry.version)
      throw new Error(
        `Archive identity/version differs from manifest: ${entry.package}`,
      );
    if (!pkg.exports?.["./server"] || (entry.web && !pkg.exports?.["./web"]))
      throw new Error(
        `Missing /server or /web package export: ${entry.package}`,
      );
    if (
      Object.keys(pkg.dependencies ?? {}).some((name) =>
        name.startsWith("@owneverything/"),
      )
    )
      throw new Error(
        `Plugin must use platform peerDependencies: ${entry.package}`,
      );
  }
  // Exclusive creation is outside the try: never delete a pre-existing directory.
  await mkdir(destination);
  try {
    await cp(root, destination, {
      recursive: true,
      filter: async (source) => {
        if (source === root) return true;
        const parts = relative(root, source).split(sep);
        if (
          parts.some(
            (p) =>
              excluded.has(p) || (p.startsWith(".env") && p !== ".env.example"),
          )
        )
          return false;
        if ((await lstat(source)).isSymbolicLink())
          throw new Error(
            `Materialize source symlinks before preparation: ${source}`,
          );
        return true;
      },
      // Keep source symlinks out of the artifact; dependencies are installed afresh.
      dereference: true,
    });
    // Check the copied bytes too; a changed source archive must not slip through preparation.
    for (const entry of manifest.plugins) {
      if (
        createHash("sha256")
          .update(await readFile(join(destination, entry.archive)))
          .digest("hex") !== entry.sha256
      )
        throw new Error(
          `Plugin archive changed during preparation: ${entry.package}`,
        );
    }
    const pkgPath = join(destination, "package.json");
    const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
    if (JSON.stringify(pkg).includes("workspace:"))
      throw new Error(
        "Prepare a standalone installation first with pnpm package:installation",
      );
    pkg.dependencies ??= {};
    for (const entry of manifest.plugins) {
      if (
        pkg.devDependencies?.[entry.package] ||
        pkg.peerDependencies?.[entry.package]
      )
        throw new Error(
          `Plugin also appears outside dependencies: ${entry.package}`,
        );
      pkg.dependencies[entry.package] = `file:${entry.archive}`;
    }
    await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
    const composition = generatePluginComposition(manifest);
    await writeFile(
      join(destination, "src/composition/plugins.server.ts"),
      composition.server,
    );
    await writeFile(
      join(destination, "src/composition/plugins.web.ts"),
      composition.web,
    );
    await writeFile(
      join(destination, "scripts/check-plugins.ts"),
      pluginCheckSource(manifest),
    );
    await command(
      "pnpm",
      [
        "install",
        "--ignore-scripts",
        "--strict-peer-dependencies",
        "--no-frozen-lockfile",
      ],
      destination,
    );
    await command(
      "pnpm",
      ["exec", "node", "--import", "tsx", "scripts/check-plugins.ts"],
      destination,
    );
    await command("pnpm", ["typecheck"], destination);
    await command("pnpm", ["test"], destination);
    await command("pnpm", ["build"], destination);
    await writeFile(
      join(destination, "plugins.json"),
      JSON.stringify(manifest, null, 2) + "\n",
    );
    return destination;
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

export async function runPluginInstallerCli(args = process.argv.slice(2)) {
  const [command, destination, ...rest] = args;
  if (command !== "prepare" || !destination || rest.length)
    throw new Error("Usage: pnpm plugins prepare <new-candidate-directory>");
  console.log(
    `Prepared ${await preparePluginInstallation(process.cwd(), destination)}. Run database preflight/migrations before switching deployments.`,
  );
}
