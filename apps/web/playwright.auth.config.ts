import { defineConfig, devices } from "@playwright/test";
import { authFixture as fixture } from "./tests/auth-fixture.ts";

export default defineConfig({
  outputDir: "test-results/auth",
  testDir: "./tests",
  testMatch: ["inbox.spec.ts", "memory.spec.ts", "memory-knowledge.spec.ts", "auth.spec.ts", "messaging.spec.ts", "documents.spec.ts", "agent-management.spec.ts", "agent-os.spec.ts", "record-panels.spec.ts", "work-queue.spec.ts", "transient-panels.spec.ts", "workspace-search.spec.ts", "crm-workspace.spec.ts", "crm-pipeline.spec.ts", "message-search.spec.ts", "bulk-tasks.spec.ts", "project-portfolio.spec.ts", "record-drafts.spec.ts", "task-calendar.spec.ts", "support-inbox.spec.ts", "bulk-tickets.spec.ts", "support-desk.spec.ts", "support-email.spec.ts", "email-setup.spec.ts", "github.spec.ts", "issue-tracking.spec.ts", "calendar.spec.ts", "document-collaboration.spec.ts", "notifications.spec.ts", "reports.spec.ts", "ops.spec.ts", "remote-plugins.spec.ts", "registered-agents.spec.ts", "approvals.spec.ts", "slack-approvals.spec.ts", "audit.spec.ts", "catalog.spec.ts", "external-apps.spec.ts", "open-integrations.spec.ts", "automations.spec.ts", "phase1-craft.spec.ts", "phase2-projects.spec.ts", "phase3-documents.spec.ts", "phase4-crm.spec.ts", "phase5-cross-module.spec.ts", "team-handoff.spec.ts", "ui-plugins.spec.ts"],
  workers: 1,
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  use: { baseURL: fixture.origin, trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "node --import tsx tests/setup-auth.ts && pnpm start",
    url: `${fixture.origin}/login`,
    env: {
      PORT: fixture.port,
      OWNEVERYTHING_SLACK_TEAM_ID: "TTEST",
      OWNEVERYTHING_SLACK_APP_ID: "ATEST",
      OWNEVERYTHING_SLACK_BOT_USER_ID: "UTEST",
      OWNEVERYTHING_SLACK_SIGNING_SECRET: "disposable-slack-signing-secret-for-tests",
      OWNEVERYTHING_GITHUB_WEBHOOK_SECRET: "disposable-github-webhook-secret-for-browser-tests",
      HOST: "127.0.0.1",
      OWNEVERYTHING_AUTH_MODE: "local",
      OWNEVERYTHING_PUBLIC_URL: fixture.origin,
      OWNEVERYTHING_AUTH_SECRET: fixture.secret,
      OWNEVERYTHING_ORGANIZATION_ID: fixture.organizationId,
      OWNEVERYTHING_AGENT_ENCRYPTION_KEY: fixture.agentEncryptionKey,
      OWNEVERYTHING_APP_ENCRYPTION_KEY: fixture.appEncryptionKey,
      OWNEVERYTHING_EMBEDDED_WORKER_LOOPS: "0",
      // `email-setup.spec.ts` listens here as a stand-in for the mail provider.
      OWNEVERYTHING_AGENTMAIL_API_URL: `http://127.0.0.1:${Number(fixture.port) + 400}`,
    },
    reuseExistingServer: false,
  },
});
