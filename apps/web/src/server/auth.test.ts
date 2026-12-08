import { test } from "node:test";
import assert from "node:assert/strict";
import {
  randomUUID,
  randomInt,
  generateKeyPairSync,
  sign,
  createHash,
} from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { setWorkspaceAppEnabled } from "@owneverything/core";
import {
  createAuth,
  requirePrincipal,
  type AuthConfig,
} from "@owneverything/core/auth";
import {
  bindOidcIdentity,
  setMembership,
  resetLocalPassword,
} from "@owneverything/core/auth/admin";
import { CompanyRecord } from "@owneverything/contracts";
import { createPlatform } from "./platform.ts";
import { handleAction } from "@owneverything/host/server";
import { rolePermissions } from "./workspace.ts";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { approvalExample } from "./customer-plugin.example.ts";

const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";
const origin = "http://127.0.0.1:3000";
const secret = "test-secret-not-for-production-".repeat(2);
const password = "Local-test-password-9284";
const config = (): AuthConfig => ({
  mode: "local",
  baseURL: origin,
  secret,
  organizationId: `auth-${randomUUID()}`,
});
function request(
  path: string,
  body: unknown,
  cookie = "",
  requestOrigin = origin,
) {
  return new Request(`${origin}/api/auth/${path}`, {
    method: "POST",
    headers: {
      origin: requestOrigin,
      "content-type": "application/json",
      cookie,
      "x-real-ip": `198.18.${randomInt(1, 254)}.${randomInt(1, 254)}`,
    },
    body: JSON.stringify(body),
  });
}
function cookies(response: Response) {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

test(
  "local sessions, HTTP actions, roles, retries, plugin policy and revocation",
  { skip },
  async () => {
    const platform = createPlatform(url!, [crm, approvalExample]);
    const policy = config();
    const auth = createAuth(platform.db, policy);
    const provisioner = createAuth(platform.db, policy, { provisioning: true });
    const email = `${randomUUID()}@example.test`;
    const principal = (headers: Headers) =>
      requirePrincipal(
        platform.db,
        auth,
        policy.organizationId,
        headers,
        rolePermissions,
      );
    const workspace = { config: policy, platform, auth, principal };
    try {
      await platform.migrate();
      await setWorkspaceAppEnabled(platform.db, policy.organizationId, "crm", true);
      const signup = await auth.handler(
        request("sign-up/email", { email, password, name: "Test user" }),
      );
      assert.equal(signup.status, 400);
      const created = await provisioner.api.signUpEmail({
        body: { email, password, name: "Test user" },
      });
      const login = async (pw = password) =>
        auth.handler(request("sign-in/email", { email, password: pw }));
      assert.equal((await login("incorrect-password")).status, 401);
      let response = await login();
      assert.equal(response.status, 200);
      let cookie = cookies(response);
      assert.match(response.headers.get("set-cookie")!, /HttpOnly/i);
      const invoke = (
        body: unknown,
        requestOrigin = origin,
        sessionCookie = cookie,
      ) =>
        handleAction(
          request("../actions", body, sessionCookie, requestOrigin),
          workspace,
        );
      assert.equal(
        (await invoke({ action: "crm.company.list", input: {} }, origin, ""))
          .status,
        401,
      );
      assert.equal(
        (await invoke({ action: "crm.company.list", input: {} })).status,
        403,
      );
      await setMembership(
        platform.db,
        policy.organizationId,
        created.user.id,
        "viewer",
      );
      cookie = cookies(await login());
      assert.equal(
        (await invoke({ action: "crm.company.list", input: {} })).status,
        200,
      );
      assert.equal(
        (
          await invoke({
            action: "crm.company.create",
            input: { name: "Forbidden" },
            idempotencyKey: randomUUID(),
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await invoke(
            { action: "crm.company.list", input: {} },
            "https://untrusted.example",
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await invoke({
            action: "crm.company.list",
            input: {},
            principal: { permissions: ["customer:write"] },
          })
        ).status,
        400,
      );
      await setMembership(
        platform.db,
        policy.organizationId,
        created.user.id,
        "editor",
      );
      assert.equal(
        (await invoke({ action: "crm.company.list", input: {} })).status,
        401,
      );
      cookie = cookies(await login());
      const body = {
        action: "crm.company.create",
        input: { name: "Fictional auth test company" },
        idempotencyKey: randomUUID(),
      };
      response = await invoke(body);
      assert.equal(response.status, 200);
      const company = CompanyRecord.parse((await response.json()).result);
      assert.deepEqual((await (await invoke(body)).json()).result, company);
      assert.equal(
        (
          await invoke({
            action: "crm.deal.create",
            input: {
              name: "Needs approval",
              companyId: company.id,
              valueMinor: 1200,
              currency: "USD",
              stage: "won",
            },
            idempotencyKey: randomUUID(),
          })
        ).status,
        400,
      );
      const update = {
        action: "crm.company.update",
        input: {
          id: company.id,
          name: "Changed",
          expectedVersion: company.version,
        },
        idempotencyKey: randomUUID(),
      };
      assert.equal((await invoke(update)).status, 200);
      assert.equal(
        (await invoke({ ...update, idempotencyKey: randomUUID() })).status,
        409,
      );
      await assert.rejects(
        requirePrincipal(
          platform.db,
          auth,
          "another-workspace",
          new Headers({ cookie }),
          rolePermissions,
        ),
        /workspace access/,
      );
      await resetLocalPassword(platform.db, created.user.id, `${password}-new`);
      assert.equal(
        (await invoke({ action: "crm.company.list", input: {} })).status,
        401,
      );
      assert.equal((await login()).status, 401);
      cookie = cookies(await login(`${password}-new`));
      await auth.handler(request("sign-out", {}, cookie));
      assert.equal(
        (await invoke({ action: "crm.company.list", input: {} })).status,
        401,
      );
    } finally {
      await platform.close();
    }
  },
);

test(
  "OIDC verifies signed identity and PKCE, refuses email linking, and grants no implicit access",
  { skip },
  async () => {
    const platform = createPlatform(url!);
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    let issuer = "";
    let nonce = "";
    let challenge = "";
    let email = `${randomUUID()}@example.test`;
    let subject = "subject-1";
    let invalidAudience = false;
    let omitIdToken = false;
    const server = createServer(async (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/.well-known/openid-configuration")
        return res.end(
          JSON.stringify({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/jwks`,
            userinfo_endpoint: `${issuer}/userinfo`,
            response_types_supported: ["code"],
            subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: ["RS256"],
            code_challenge_methods_supported: ["S256"],
          }),
        );
      if (req.url === "/jwks")
        return res.end(
          JSON.stringify({
            keys: [
              {
                ...publicKey.export({ format: "jwk" }),
                kid: "test",
                alg: "RS256",
                use: "sig",
              },
            ],
          }),
        );
      if (req.url === "/token") {
        let body = "";
        for await (const chunk of req) body += chunk;
        const verifier = new URLSearchParams(body).get("code_verifier") ?? "";
        if (
          createHash("sha256").update(verifier).digest("base64url") !==
          challenge
        ) {
          res.statusCode = 400;
          return res.end(JSON.stringify({ error: "invalid_grant" }));
        }
        const now = Math.floor(Date.now() / 1000);
        const payload = {
          iss: issuer,
          sub: subject,
          aud: invalidAudience ? "wrong-client" : "test-client",
          exp: now + 300,
          iat: now,
          nonce,
          email,
          email_verified: true,
          name: "SSO test user",
        };
        const message = [
          JSON.stringify({ alg: "RS256", kid: "test" }),
          JSON.stringify(payload),
        ]
          .map((s) => Buffer.from(s).toString("base64url"))
          .join(".");
        const token = `${message}.${sign("RSA-SHA256", Buffer.from(message), privateKey).toString("base64url")}`;
        return res.end(
          JSON.stringify({
            access_token: "test-access-token",
            token_type: "Bearer",
            expires_in: 300,
            ...(omitIdToken ? {} : { id_token: token }),
          }),
        );
      }
      if (req.url === "/userinfo")
        return res.end(
          JSON.stringify({
            sub: subject,
            email,
            email_verified: true,
            name: "SSO test user",
          }),
        );
      res.statusCode = 404;
      res.end("{}");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    issuer = `http://127.0.0.1:${address.port}`;
    const policy: AuthConfig = {
      ...config(),
      mode: "both",
      oidc: {
        discoveryUrl: `${issuer}/.well-known/openid-configuration`,
        clientId: "test-client",
        clientSecret: "test-client-secret",
      },
    };
    const auth = createAuth(platform.db, policy);
    async function flow() {
      const begin = await auth.handler(
        request("sign-in/social", { provider: "company", callbackURL: "/" }),
      );
      assert.equal(begin.status, 200);
      const authorization = new URL((await begin.json()).url);
      nonce = authorization.searchParams.get("nonce") ?? "";
      challenge = authorization.searchParams.get("code_challenge") ?? "";
      assert.ok(challenge);
      assert.equal(
        authorization.searchParams.get("code_challenge_method"),
        "S256",
      );
      return auth.handler(
        new Request(
          `${origin}/api/auth/callback/company?code=test-code&state=${authorization.searchParams.get("state")}`,
          { headers: { cookie: cookies(begin), "x-real-ip": "192.0.2.21" } },
        ),
      );
    }
    try {
      await platform.migrate();
      await setWorkspaceAppEnabled(platform.db, policy.organizationId, "crm", true);
      let callback = await flow();
      assert.equal(callback.status, 302);
      let cookie = cookies(callback);
      const current = await auth.api.getSession({
        headers: new Headers({ cookie }),
      });
      assert.ok(current);
      await assert.rejects(
        requirePrincipal(
          platform.db,
          auth,
          policy.organizationId,
          new Headers({ cookie }),
          rolePermissions,
        ),
        /workspace access/,
      );
      await setMembership(
        platform.db,
        policy.organizationId,
        current.user.id,
        "viewer",
      );
      callback = await flow();
      cookie = cookies(callback);
      assert.equal(
        (
          await requirePrincipal(
            platform.db,
            auth,
            policy.organizationId,
            new Headers({ cookie }),
            rolePermissions,
          )
        ).actor.id,
        current.user.id,
      );
      // A mode change invalidates prior sessions, even when the signing secret is unchanged.
      const stricter = createAuth(platform.db, { ...policy, mode: "oidc" });
      await assert.rejects(
        requirePrincipal(
          platform.db,
          stricter,
          policy.organizationId,
          new Headers({ cookie }),
          rolePermissions,
        ),
        /policy changed/,
      );
      assert.equal(
        (await stricter.handler(request("sign-in/email", { email, password })))
          .status,
        400,
      );
      subject = "different-subject-same-email";
      callback = await flow();
      assert.equal(
        await auth.api.getSession({
          headers: new Headers({ cookie: cookies(callback) }),
        }),
        null,
      );
      email = `${randomUUID()}@example.test`;
      invalidAudience = true;
      callback = await flow();
      assert.equal(
        await auth.api.getSession({
          headers: new Headers({ cookie: cookies(callback) }),
        }),
        null,
      );
      invalidAudience = false;
      omitIdToken = true;
      callback = await flow();
      assert.equal(
        await auth.api.getSession({
          headers: new Headers({ cookie: cookies(callback) }),
        }),
        null,
      );
      omitIdToken = false;
      const local = await createAuth(platform.db, policy, {
        provisioning: true,
      }).api.signUpEmail({ body: { email, password, name: "Migrating user" } });
      callback = await flow();
      assert.equal(
        await auth.api.getSession({
          headers: new Headers({ cookie: cookies(callback) }),
        }),
        null,
      );
      await bindOidcIdentity(platform.db, policy, local.user.id, subject);
      callback = await flow();
      assert.equal(
        (
          await auth.api.getSession({
            headers: new Headers({ cookie: cookies(callback) }),
          })
        )?.user.id,
        local.user.id,
      );
      await assert.rejects(
        bindOidcIdentity(platform.db, policy, current.user.id, subject),
      );
    } finally {
      await platform.close();
      server.close();
      await once(server, "close");
    }
  },
);
