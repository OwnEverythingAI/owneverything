/** Set `OWNEVERYTHING_E2E_PORT` to run this suite beside another checkout's. */
const port = process.env["OWNEVERYTHING_E2E_PORT"] ?? "3101";

export const authFixture = {
  port,
  origin: `http://127.0.0.1:${port}`,
  organizationId: "browser-auth-test",
  secret: "disposable-browser-test-secret-never-deploy-this",
  ownerEmail: "owner.browser@example.test",
  editorEmail: "editor.browser@example.test",
  viewerEmail: "viewer.browser@example.test",
  password: "Disposable-browser-password-2948",
  agentEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
  appEncryptionKey: Buffer.alloc(32, 9).toString("base64"),
};
