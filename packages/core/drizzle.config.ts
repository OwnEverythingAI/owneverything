import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: [
    "./src/db/schema.ts",
    "./src/workspace/agent-schema.ts",
    "./src/workspace/app-schema.ts",
    "./src/workspace/custom-module-schema.ts",
    "./src/workspace/ui-plugin-schema.ts",
    "./src/workspace/approval-schema.ts",
    "./src/workspace/connection-schema.ts",
    "./src/workspace/notification-schema.ts",
    "./src/workspace/notification-delivery-schema.ts",
    "./src/workspace/personal-token-schema.ts",
    "./src/workspace/suppression-schema.ts",
    "./src/workspace/email-dispatch-schema.ts",
    "./src/workspace/email-connection-schema.ts",
    "./src/db/records.ts",
    "./src/auth/schema.ts",
    "./src/configuration/schema.ts",
  ],
  out: "./drizzle",
});
