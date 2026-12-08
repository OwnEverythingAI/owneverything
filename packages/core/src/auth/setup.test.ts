import assert from "node:assert/strict";
import { test } from "node:test";
import { parseWorkspaceSetupInput, workspaceSetupCode } from "./setup.ts";
import type { AuthConfig } from "./config.ts";

test("setup codes survive restarts and are scoped to the workspace and auth secret", () => {
  const config: AuthConfig = {
    mode: "local", baseURL: "http://localhost:3000",
    secret: "test-secret-".repeat(4), organizationId: "test-workspace",
  };
  const code = workspaceSetupCode(config);
  assert.match(code, /^[a-f0-9]{64}$/);
  assert.equal(workspaceSetupCode({ ...config }), code);
  assert.notEqual(workspaceSetupCode({ ...config, organizationId: "another-workspace" }), code);
  assert.notEqual(workspaceSetupCode({ ...config, secret: "different-secret-".repeat(4) }), code);
});

test("parseWorkspaceSetupInput accepts and normalizes uppercase 64-char hex setup codes", () => {
  const upper = "ABCDEF0123456789".repeat(4);
  const parsed = parseWorkspaceSetupInput({
    code: `  ${upper}  `,
    name: "Workspace Owner",
    email: "OWNER@Example.COM",
    password: "ValidPassword123!",
  });
  assert.equal(parsed.code, upper.toLowerCase());
  assert.equal(parsed.email, "owner@example.com");
  assert.throws(() =>
    parseWorkspaceSetupInput({
      code: "Z".repeat(64),
      name: "Bad",
      email: "bad@example.com",
      password: "ValidPassword123!",
    }),
  );
});
