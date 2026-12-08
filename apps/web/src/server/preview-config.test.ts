import assert from "node:assert/strict";
import { test } from "node:test";
import { previewConfig } from "../../scripts/preview-config.ts";
const valid = {
  DATABASE_URL: "postgres://user:password@127.0.0.1:55493/local_preview",
  OWNEVERYTHING_PREVIEW_PASSWORD: "fictional-preview-password",
  OWNEVERYTHING_AUTH_SECRET: "a-local-preview-secret-longer-than-32-characters",
  OWNEVERYTHING_PUBLIC_URL: "http://127.0.0.1:4174",
  OWNEVERYTHING_ORGANIZATION_ID: "workspace-preview",
};
test("populated previews reject remote databases, ordinary databases, external origins and missing credentials before writes", () => {
  assert.equal(previewConfig(valid).baseURL, valid.OWNEVERYTHING_PUBLIC_URL);
  for (const patch of [
    {
      DATABASE_URL:
        "postgres://user:password@database.example.test/local_preview",
    },
    { DATABASE_URL: "postgres://user:password@localhost/production" },
    { DATABASE_URL: "https://localhost/local_preview" },
    { DATABASE_URL: "postgres://localhost/local_preview?host=example.test" },
    { DATABASE_URL: "postgres://localhost/local_preview#fragment" },
    { OWNEVERYTHING_PUBLIC_URL: "https://example.test" },
    { OWNEVERYTHING_PUBLIC_URL: "http://localhost:4174/path" },
    { OWNEVERYTHING_PREVIEW_PASSWORD: "short" },
    { OWNEVERYTHING_AUTH_SECRET: "short" },
    { OWNEVERYTHING_ORGANIZATION_ID: "production" },
  ])
    assert.throws(() => previewConfig({ ...valid, ...patch }));
  assert.throws(() => previewConfig({}));
});
