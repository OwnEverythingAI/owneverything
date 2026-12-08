import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  outputDir: "test-results/demo",
  testDir: "./tests",
  testMatch: "shell.spec.ts",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  use: { baseURL: "http://127.0.0.1:3100", trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "pnpm start",
    url: "http://127.0.0.1:3100",
    env: { PORT: "3100", HOST: "127.0.0.1" },
    reuseExistingServer: false,
  },
});
