import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  type JsonWebKey,
  type KeyObject,
} from "node:crypto";
import {
  authenticatePersonalToken,
  type Db,
  type DbExecutor,
} from "@owneverything/core";
import { listUsers } from "@owneverything/core/auth/admin";
import type { McpWorkspace } from "./http.ts";

const noStore = { "Cache-Control": "no-store" };
const jwksCacheControl = { "Cache-Control": "public, max-age=300" };
const DEFAULT_ID_TOKEN_TTL_SECONDS = 3600;

export type OidcSigningAlg = "RS256" | "ES256";

export type OidcPublicJwk =
  | {
      kty: "RSA";
      n: string;
      e: string;
      kid: string;
      use: "sig";
      alg: "RS256";
    }
  | {
      kty: "EC";
      crv: "P-256";
      x: string;
      y: string;
      kid: string;
      use: "sig";
      alg: "ES256";
    };

export interface OidcJwks {
  keys: OidcPublicJwk[];
}

export interface SignOidcIdTokenInput {
  issuer: string;
  subject: string;
  audience: string;
  email?: string | null;
  name?: string | null;
  nonce?: string;
  authTime?: number;
  expiresInSeconds?: number;
  /** Optional clock override in epoch seconds (defaults to current time). */
  nowSeconds?: number;
}

export interface VerifyOidcIdTokenExpected {
  issuer?: string;
  audience?: string;
  subject?: string;
  nonce?: string;
  /** Optional clock override in epoch seconds (defaults to current time). */
  nowSeconds?: number;
  /** Allowed clock skew in seconds (defaults to 0). */
  clockToleranceSeconds?: number;
}

export interface OidcIdTokenClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  iat: number;
  exp: number;
  auth_time?: number;
  nonce?: string;
  email?: string;
  name?: string;
  [key: string]: unknown;
}

export interface OidcUserProfile {
  id: string;
  email: string;
  name: string;
}

export interface OidcUserinfoOptions {
  /** Override Bearer token validation and profile resolution for deterministic tests. */
  authenticateBearer?: (
    token: string,
    workspace: NonNullable<McpWorkspace>,
  ) => Promise<OidcUserProfile | null>;
}

interface OidcSigningKey {
  privateKey: KeyObject;
  publicKey: KeyObject;
  alg: OidcSigningAlg;
  kid: string;
  publicJwk: OidcPublicJwk;
}

let cachedGeneratedKey: OidcSigningKey | null = null;
let cachedEnvPem: string | null = null;
let cachedEnvKey: OidcSigningKey | null = null;

function computeJwkThumbprint(jwk: JsonWebKey): string {
  if (
    jwk.kty === "RSA" &&
    typeof jwk.e === "string" &&
    typeof jwk.n === "string"
  ) {
    // RFC 7638 canonical member order for RSA: e, kty, n
    const canonical = JSON.stringify({ e: jwk.e, kty: "RSA", n: jwk.n });
    return createHash("sha256").update(canonical).digest("base64url");
  }
  if (
    jwk.kty === "EC" &&
    typeof jwk.crv === "string" &&
    typeof jwk.x === "string" &&
    typeof jwk.y === "string"
  ) {
    // RFC 7638 canonical member order for EC: crv, kty, x, y
    const canonical = JSON.stringify({
      crv: jwk.crv,
      kty: "EC",
      x: jwk.x,
      y: jwk.y,
    });
    return createHash("sha256").update(canonical).digest("base64url");
  }
  throw new Error("Unsupported OIDC signing key format");
}

function buildSigningKey(
  privateKey: KeyObject,
  publicKey: KeyObject,
): OidcSigningKey {
  const exported = publicKey.export({ format: "jwk" });
  const kid = computeJwkThumbprint(exported);
  if (
    exported.kty === "RSA" &&
    typeof exported.n === "string" &&
    typeof exported.e === "string"
  ) {
    return {
      privateKey,
      publicKey,
      alg: "RS256",
      kid,
      publicJwk: {
        kty: "RSA",
        n: exported.n,
        e: exported.e,
        kid,
        use: "sig",
        alg: "RS256",
      },
    };
  }
  if (
    exported.kty === "EC" &&
    exported.crv === "P-256" &&
    typeof exported.x === "string" &&
    typeof exported.y === "string"
  ) {
    return {
      privateKey,
      publicKey,
      alg: "ES256",
      kid,
      publicJwk: {
        kty: "EC",
        crv: "P-256",
        x: exported.x,
        y: exported.y,
        kid,
        use: "sig",
        alg: "ES256",
      },
    };
  }
  throw new Error(
    "OWNEVERYTHING_OIDC_PRIVATE_KEY must be an RSA (RS256) or P-256 EC (ES256) private key",
  );
}

function getOidcSigningKey(): OidcSigningKey {
  const rawEnv = process.env["OWNEVERYTHING_OIDC_PRIVATE_KEY"]?.trim();
  if (rawEnv) {
    if (cachedEnvPem === rawEnv && cachedEnvKey) {
      return cachedEnvKey;
    }
    const normalizedPem = rawEnv.replace(/\\n/g, "\n");
    let privateKey: KeyObject;
    try {
      privateKey = createPrivateKey(normalizedPem);
    } catch {
      throw new Error(
        "Invalid PEM private key in OWNEVERYTHING_OIDC_PRIVATE_KEY",
      );
    }
    const publicKey = createPublicKey(privateKey);
    const key = buildSigningKey(privateKey, publicKey);
    cachedEnvPem = rawEnv;
    cachedEnvKey = key;
    return key;
  }
  if (!cachedGeneratedKey) {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    cachedGeneratedKey = buildSigningKey(privateKey, publicKey);
  }
  return cachedGeneratedKey;
}

function base64UrlEncodeJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function base64UrlDecodeJson(segment: string): unknown {
  const decoded = Buffer.from(segment, "base64url").toString("utf8");
  return JSON.parse(decoded) as unknown;
}

function baseUrlOf(workspace: NonNullable<McpWorkspace>): string {
  return workspace.config.baseURL.replace(/\/+$/, "");
}

/** Exports the active OIDC public JSON Web Key Set (never includes private key material). */
export function exportPublicJwks(): OidcJwks {
  const key = getOidcSigningKey();
  return {
    keys: [{ ...key.publicJwk }],
  };
}

/** Signs a standard compact OIDC ID Token JWT (`header.payload.signature`). */
export function signOidcIdToken(input: SignOidcIdTokenInput): string {
  const key = getOidcSigningKey();
  const now =
    input.nowSeconds !== undefined
      ? Math.floor(input.nowSeconds)
      : Math.floor(Date.now() / 1000);
  const ttl = input.expiresInSeconds ?? DEFAULT_ID_TOKEN_TTL_SECONDS;
  const header = {
    alg: key.alg,
    typ: "JWT",
    kid: key.kid,
  };
  const payload: Record<string, unknown> = {
    iss: input.issuer,
    sub: input.subject,
    aud: input.audience,
    iat: now,
    exp: now + ttl,
  };
  if (typeof input.authTime === "number") {
    payload["auth_time"] = Math.floor(input.authTime);
  }
  if (typeof input.nonce === "string" && input.nonce.length > 0) {
    payload["nonce"] = input.nonce;
  }
  if (typeof input.email === "string" && input.email.length > 0) {
    payload["email"] = input.email;
  }
  if (typeof input.name === "string" && input.name.length > 0) {
    payload["name"] = input.name;
  }

  const encodedHeader = base64UrlEncodeJson(header);
  const encodedPayload = base64UrlEncodeJson(payload);
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature =
    key.alg === "ES256"
      ? cryptoSign("sha256", Buffer.from(signingInput, "utf8"), {
          key: key.privateKey,
          dsaEncoding: "ieee-p1363",
        }).toString("base64url")
      : cryptoSign(
          "sha256",
          Buffer.from(signingInput, "utf8"),
          key.privateKey,
        ).toString("base64url");

  return `${signingInput}.${signature}`;
}

/** Verifies a compact OIDC ID Token JWT against a JWKS document and expected claims. */
export function verifyOidcIdToken(
  jwt: string,
  jwks: OidcJwks,
  expected: VerifyOidcIdTokenExpected = {},
): OidcIdTokenClaims {
  const parts = jwt.split(".");
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
    throw new Error("Malformed JWT");
  }
  const [encodedHeader, encodedPayload, encodedSignature] = parts as [
    string,
    string,
    string,
  ];
  let rawHeader: unknown;
  let rawPayload: unknown;
  try {
    rawHeader = base64UrlDecodeJson(encodedHeader);
    rawPayload = base64UrlDecodeJson(encodedPayload);
  } catch {
    throw new Error("Invalid JWT encoding");
  }
  if (
    !rawHeader ||
    typeof rawHeader !== "object" ||
    Array.isArray(rawHeader) ||
    !rawPayload ||
    typeof rawPayload !== "object" ||
    Array.isArray(rawPayload)
  ) {
    throw new Error("Invalid JWT structure");
  }
  const header = rawHeader as Record<string, unknown>;
  const payload = rawPayload as Record<string, unknown>;

  const alg = header["alg"];
  if (alg !== "RS256" && alg !== "ES256") {
    throw new Error(`Unsupported JWT alg: ${String(alg)}`);
  }
  if (header["typ"] !== undefined && header["typ"] !== "JWT") {
    throw new Error(`Unsupported JWT typ: ${String(header["typ"])}`);
  }
  const kid = header["kid"];
  if (typeof kid !== "string" || kid.length === 0) {
    throw new Error("Missing JWT kid header");
  }

  const jwk = jwks.keys.find(
    (candidate) =>
      candidate.kid === kid &&
      candidate.use === "sig" &&
      candidate.alg === alg,
  );
  if (!jwk) {
    throw new Error(`No matching JWK found for kid "${kid}" and alg "${alg}"`);
  }
  if (
    (alg === "RS256" && jwk.kty !== "RSA") ||
    (alg === "ES256" && jwk.kty !== "EC")
  ) {
    throw new Error("JWK key type does not match JWT alg");
  }

  const publicKey = createPublicKey({
    key: jwk as unknown as JsonWebKey,
    format: "jwk",
  });
  const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, "utf8");
  const signature = Buffer.from(encodedSignature, "base64url");
  const valid =
    alg === "ES256"
      ? cryptoVerify(
          "sha256",
          signingInput,
          { key: publicKey, dsaEncoding: "ieee-p1363" },
          signature,
        )
      : cryptoVerify("sha256", signingInput, publicKey, signature);
  if (!valid) {
    throw new Error("Invalid JWT signature");
  }

  if (
    typeof payload["iss"] !== "string" ||
    typeof payload["sub"] !== "string" ||
    (typeof payload["aud"] !== "string" &&
      !(
        Array.isArray(payload["aud"]) &&
        payload["aud"].every((a) => typeof a === "string")
      )) ||
    typeof payload["iat"] !== "number" ||
    !Number.isFinite(payload["iat"]) ||
    typeof payload["exp"] !== "number" ||
    !Number.isFinite(payload["exp"])
  ) {
    throw new Error("Missing or invalid standard JWT claims");
  }

  const now =
    expected.nowSeconds !== undefined
      ? Math.floor(expected.nowSeconds)
      : Math.floor(Date.now() / 1000);
  const skew = expected.clockToleranceSeconds ?? 0;

  if (now - skew >= payload["exp"]) {
    throw new Error("JWT is expired");
  }
  if (
    typeof payload["nbf"] === "number" &&
    Number.isFinite(payload["nbf"]) &&
    now + skew < payload["nbf"]
  ) {
    throw new Error("JWT is not yet valid");
  }
  if (expected.issuer !== undefined && payload["iss"] !== expected.issuer) {
    throw new Error("JWT issuer mismatch");
  }
  if (expected.audience !== undefined) {
    const aud = payload["aud"];
    const audMatches = Array.isArray(aud)
      ? aud.includes(expected.audience)
      : aud === expected.audience;
    if (!audMatches) {
      throw new Error("JWT audience mismatch");
    }
  }
  if (expected.subject !== undefined && payload["sub"] !== expected.subject) {
    throw new Error("JWT subject mismatch");
  }
  if (expected.nonce !== undefined && payload["nonce"] !== expected.nonce) {
    throw new Error("JWT nonce mismatch");
  }

  return payload as OidcIdTokenClaims;
}

/** Looks up a workspace user's profile (`{ id, email, name }`) for OIDC claims. */
export async function lookupOidcUser(
  db: DbExecutor,
  userId: string,
): Promise<OidcUserProfile | null> {
  const users = await listUsers(db as Db);
  const found = users.find((entry) => entry.id === userId);
  if (!found) return null;
  return {
    id: found.id,
    email: found.email,
    name: found.name,
  };
}

/** OpenID Connect Discovery 1.0 (`GET /.well-known/openid-configuration`). */
export function handleOidcDiscovery(workspace: McpWorkspace | null): Response {
  if (!workspace) {
    return Response.json(
      { error: "OIDC discovery requires a configured workspace" },
      { status: 404, headers: noStore },
    );
  }
  const baseURL = baseUrlOf(workspace);
  const alg = getOidcSigningKey().alg;
  return Response.json(
    {
      issuer: baseURL,
      authorization_endpoint: `${baseURL}/api/mcp/oauth/authorize`,
      token_endpoint: `${baseURL}/api/mcp/oauth/token`,
      userinfo_endpoint: `${baseURL}/api/oidc/userinfo`,
      jwks_uri: `${baseURL}/.well-known/jwks.json`,
      registration_endpoint: `${baseURL}/api/mcp/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: [alg],
      scopes_supported: ["openid", "profile", "email", "mcp"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      code_challenge_methods_supported: ["S256"],
      claims_supported: [
        "sub",
        "iss",
        "aud",
        "exp",
        "iat",
        "nonce",
        "email",
        "name",
      ],
    },
    { status: 200, headers: noStore },
  );
}

/** Public JWKS endpoint (`GET /.well-known/jwks.json`). */
export function handleOidcJwks(): Response {
  return Response.json(exportPublicJwks(), {
    status: 200,
    headers: jwksCacheControl,
  });
}

function bearerUnauthorized(errorCode?: "invalid_token"): Response {
  const wwwAuthenticate = errorCode
    ? `Bearer realm="owneverything", error="${errorCode}"`
    : 'Bearer realm="owneverything"';
  return Response.json(
    {
      error: errorCode ?? "invalid_token",
      error_description: "A valid Bearer access token is required",
    },
    {
      status: 401,
      headers: {
        "WWW-Authenticate": wwwAuthenticate,
        ...noStore,
      },
    },
  );
}

/** OpenID Connect UserInfo endpoint (`GET /api/oidc/userinfo`). */
export async function handleOidcUserinfo(
  request: Request,
  workspace: McpWorkspace | null,
  options: OidcUserinfoOptions = {},
): Promise<Response> {
  if (!workspace) {
    return Response.json(
      { error: "OIDC userinfo requires a configured workspace" },
      { status: 404, headers: noStore },
    );
  }
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  if (!match) {
    return bearerUnauthorized();
  }
  const secret = match[1]!;

  let profile: OidcUserProfile | null = null;
  if (options.authenticateBearer) {
    profile = await options.authenticateBearer(secret, workspace);
  } else {
    if (!secret.startsWith("oe_user_")) {
      return bearerUnauthorized("invalid_token");
    }
    const personal = await authenticatePersonalToken(
      workspace.platform.db,
      workspace.config.organizationId,
      secret,
    );
    if (!personal) {
      return bearerUnauthorized("invalid_token");
    }
    profile = await lookupOidcUser(workspace.platform.db, personal.userId);
  }

  if (!profile) {
    return bearerUnauthorized("invalid_token");
  }

  return Response.json(
    {
      sub: profile.id,
      email: profile.email,
      name: profile.name,
    },
    { status: 200, headers: noStore },
  );
}

/** Route handlers for `GET /.well-known/openid-configuration`. */
export function oidcDiscoveryHandlers(
  workspace: () => McpWorkspace | null,
): { GET: () => Promise<Response> } {
  return {
    GET: async () => handleOidcDiscovery(workspace()),
  };
}

/** Route handlers for `GET /.well-known/jwks.json`. */
export function oidcJwksHandlers(): { GET: () => Promise<Response> } {
  return {
    GET: async () => handleOidcJwks(),
  };
}

/** Route handlers for `GET` / `POST /api/oidc/userinfo`. */
export function oidcUserinfoHandlers(
  workspace: () => McpWorkspace | null,
  options: OidcUserinfoOptions = {},
): {
  GET: (context: { request: Request }) => Promise<Response>;
  POST: (context: { request: Request }) => Promise<Response>;
} {
  return {
    GET: ({ request }) => handleOidcUserinfo(request, workspace(), options),
    POST: ({ request }) => handleOidcUserinfo(request, workspace(), options),
  };
}
