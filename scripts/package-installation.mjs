// Build an offline-copyable platform distribution; no registry publication is needed.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export function packageInstallation(
  destination,
  platformRoot = repository,
  fromInstallation,
) {
  destination = join(
    realpathSync(dirname(resolve(destination))),
    basename(destination),
  );
  const source = realpathSync(
    fromInstallation ?? join(platformRoot, "templates/customer"),
  );
  if (destination === source || destination.startsWith(source + sep))
    throw new Error("Distribution must be outside the source installation");
  if (existsSync(destination))
    throw new Error("Distribution destination already exists");
  mkdirSync(destination);
  try {
    cpSync(source, destination, {
      recursive: true,
      filter: (path) => {
        const name = basename(path);
        if (
          [
            "node_modules",
            ".git",
            ".tmp",
            ".output",
            ".nitro",
            ".tanstack",
            "dist",
          ].includes(name) ||
          (name.startsWith(".env") && name !== ".env.example")
        )
          return false;
        if (lstatSync(path).isSymbolicLink())
          throw new Error(
            `Materialize source symlinks before packaging: ${path}`,
          );
        return true;
      },
    });
    const vendor = join(destination, "vendor");
    mkdirSync(vendor, { recursive: true });
    const overrides = {};
    const packages = ["packages", "modules"].flatMap((group) =>
      readdirSync(join(platformRoot, group))
        .sort()
        .map((name) => {
          const folder = join(platformRoot, group, name);
          return {
            folder,
            pkg: JSON.parse(readFileSync(join(folder, "package.json"))),
          };
        }),
    );
    const versions = Object.fromEntries(
      packages.map(({ pkg }) => [pkg.name, pkg.version]),
    );
    for (const { folder, pkg } of packages) {
      const staging = mkdtempSync(join(tmpdir(), "owneverything-pack-"));
      try {
        // Source exports are intentional: the supported consumers are tsx and the Vite build.
        for (const item of ["src", "drizzle", "README.md"])
          if (existsSync(join(folder, item)))
            cpSync(join(folder, item), join(staging, item), {
              recursive: true,
            });
        for (const item of ["LICENSE", "NOTICE"])
          cpSync(join(platformRoot, item), join(staging, item));
        delete pkg.scripts;
        delete pkg.devDependencies;
        pkg.files = ["src", "drizzle", "README.md", "LICENSE", "NOTICE"];
        for (const kind of ["dependencies", "peerDependencies"]) {
          for (const [name, range] of Object.entries(pkg[kind] ?? {})) {
            if (range.startsWith("workspace:")) {
              if (!versions[name])
                throw new Error(`Unknown platform dependency: ${name}`);
              pkg[kind][name] = versions[name];
            }
          }
        }
        writeFileSync(
          join(staging, "package.json"),
          JSON.stringify(pkg, null, 2) + "\n",
        );
        execFileSync("pnpm", ["pack", "--pack-destination", vendor], {
          cwd: staging,
          stdio: "pipe",
        });
        const filename = `${pkg.name.replace(/^@/, "").replaceAll("/", "-")}-${pkg.version}.tgz`;
        if (!existsSync(join(vendor, filename)))
          throw new Error(`Missing packed artifact: ${filename}`);
        overrides[pkg.name] = `file:vendor/${filename}`;
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    }
    const path = join(destination, "package.json");
    const pkg = JSON.parse(readFileSync(path));
    for (const kind of ["dependencies", "devDependencies"]) {
      for (const name of Object.keys(pkg[kind] ?? {})) {
        if (name.startsWith("@owneverything/")) {
          if (!overrides[name])
            throw new Error(`Missing platform package: ${name}`);
          pkg[kind][name] = overrides[name];
        }
      }
    }
    pkg.pnpm = {
      ...pkg.pnpm,
      overrides: { ...pkg.pnpm?.overrides, ...overrides },
    };
    const installerEntry = join(destination, "scripts/plugins.ts");
    if (
      packages.find((p) => p.pkg.name === "@owneverything/host").pkg.exports[
        "./plugin-installer"
      ]
    ) {
      if (!existsSync(installerEntry))
        cpSync(
          join(repository, "templates/customer/scripts/plugins.ts"),
          installerEntry,
        );
      pkg.scripts.plugins ??= "tsx scripts/plugins.ts";
    } else {
      // Historical releases used by the acceptance proof predate this operator command.
      rmSync(installerEntry, { force: true });
      delete pkg.scripts.plugins;
    }
    writeFileSync(path, JSON.stringify(pkg, null, 2) + "\n");
    // An explicit workspace root keeps installations independent of ancestor workspaces.
    if (!existsSync(join(destination, "pnpm-workspace.yaml")))
      writeFileSync(join(destination, "pnpm-workspace.yaml"), "packages: []\n");
    for (const name of ["LICENSE", "NOTICE"])
      if (!existsSync(join(destination, name)))
        cpSync(join(platformRoot, name), join(destination, name));
    if (!existsSync(join(destination, ".gitignore")))
      writeFileSync(
        join(destination, ".gitignore"),
        "node_modules/\n.output/\n.nitro/\n.tanstack/\n.env\n.env.*\n!.env.example\n",
      );
    console.log(`Packaged standalone installation: ${destination}`);
    return destination;
  } catch (error) {
    rmSync(destination, { recursive: true, force: true });
    throw error;
  }
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [destination, flag, source, ...extra] = process.argv.slice(2);
  if (
    !destination ||
    extra.length ||
    (flag !== undefined && (flag !== "--from" || !source))
  )
    throw new Error(
      "Usage: pnpm package:installation <new-directory> [--from <existing-installation>]",
    );
  packageInstallation(
    destination,
    repository,
    source ? resolve(source) : undefined,
  );
}
