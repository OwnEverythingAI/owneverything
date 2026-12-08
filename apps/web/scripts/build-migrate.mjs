import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { build } from "vite";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(scriptsDir, "..");

await build({
  root: appRoot,
  configFile: false,
  logLevel: "warn",
  resolve: {
    conditions: ["node", "import", "module", "default"],
  },
  ssr: {
    noExternal: true,
  },
  build: {
    ssr: resolve(scriptsDir, "boot-migrate.ts"),
    outDir: resolve(appRoot, ".output-migrate"),
    emptyOutDir: true,
    target: "node22",
    rollupOptions: {
      output: {
        format: "es",
        entryFileNames: "migrate.mjs",
      },
    },
  },
});

const repoRoot = resolve(appRoot, "../..");
const migrationsOutDir = resolve(appRoot, ".output-migrate/migrations");
mkdirSync(migrationsOutDir, { recursive: true });
cpSync(
  resolve(repoRoot, "packages/core/drizzle"),
  join(migrationsOutDir, "core"),
  { recursive: true },
);
const modulesDir = resolve(repoRoot, "modules");
for (const entry of readdirSync(modulesDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const drizzleDir = join(modulesDir, entry.name, "drizzle");
  if (!existsSync(drizzleDir)) continue;
  cpSync(drizzleDir, join(migrationsOutDir, entry.name), { recursive: true });
}
