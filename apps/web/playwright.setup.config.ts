import { randomUUID } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";

// Inherited by the web server and test worker; every run gets an empty workspace.
process.env["OWNEVERYTHING_SETUP_TEST_ORGANIZATION"] ??= `browser-setup-${randomUUID()}`;
if (!process.env["DATABASE_URL"])
  throw new Error("Setup browser tests require a disposable DATABASE_URL");

export default defineConfig({
  outputDir: "test-results/setup",
  testDir: "./tests",
  testMatch: "setup.spec.ts",
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  use: { baseURL: "http://127.0.0.1:3102", trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "node --import tsx scripts/auth.ts migrate && pnpm start",
    url: "http://127.0.0.1:3102/login",
    env: {
      PORT: "3102", HOST: "127.0.0.1",
      OWNEVERYTHING_AUTH_MODE: "local",
      OWNEVERYTHING_PUBLIC_URL: "http://127.0.0.1:3102",
      OWNEVERYTHING_AUTH_SECRET: "disposable-setup-browser-secret-never-deploy-this",
      OWNEVERYTHING_ORGANIZATION_ID: process.env["OWNEVERYTHING_SETUP_TEST_ORGANIZATION"],
    },
    reuseExistingServer: false,
  },
});
