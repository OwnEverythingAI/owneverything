import { z } from "zod";

export const DEFAULT_SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
export const DEFAULT_SESSION_UPDATE_AGE_SECONDS = 60 * 60 * 24;
export const MIN_SESSION_TTL_SECONDS = 60 * 15;
export const MAX_SESSION_TTL_SECONDS = 60 * 60 * 24 * 90;

const secureUrl = z.url().refine((value) => {
  const u = new URL(value);
  return (
    !u.username &&
    !u.password &&
    (u.protocol === "https:" ||
      (u.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)))
  );
}, "Use HTTPS (HTTP is allowed only on loopback)");
export const AuthConfig = z
  .object({
    mode: z.enum(["local", "oidc", "both"]),
    baseURL: secureUrl.refine(
      (value) => new URL(value).origin === value,
      "Use an origin without a path or trailing slash",
    ),
    secret: z.string().min(32),
    organizationId: z.string().min(1),
    sessionTtlSeconds: z
      .number()
      .int()
      .min(MIN_SESSION_TTL_SECONDS)
      .max(MAX_SESSION_TTL_SECONDS)
      .optional(),
    oidc: z
      .object({
        discoveryUrl: secureUrl,
        clientId: z.string().min(1),
        clientSecret: z.string().min(1),
      })
      .optional(),
    /**
     * An optional hosting console (ADR 0088). `url` alone adds links back to
     * it; `signIn` also accepts its signed sign-in tokens.
     */
    console: z
      .object({
        url: secureUrl.refine(
          (value) => new URL(value).origin === value,
          "Use an origin without a path or trailing slash",
        ),
        signIn: z.boolean(),
      })
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.mode !== "local" && !value.oidc)
      ctx.addIssue({
        code: "custom",
        path: ["oidc"],
        message: "OIDC configuration required",
      });
    // Company SSO only: no other party may vouch for a member.
    if (value.mode === "oidc" && value.console?.signIn)
      ctx.addIssue({
        code: "custom",
        path: ["console", "signIn"],
        message: "Console sign-in is unavailable with OIDC-only sign-in",
      });
  });
export type AuthConfig = z.infer<typeof AuthConfig>;

export function resolveSessionConfig(config: Pick<AuthConfig, "sessionTtlSeconds">): {
  readonly expiresIn: number;
  readonly updateAge: number;
} {
  const expiresIn = config.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
  const updateAge = Math.min(
    DEFAULT_SESSION_UPDATE_AGE_SECONDS,
    Math.max(60, Math.floor(expiresIn / 4)),
  );
  return { expiresIn, updateAge };
}

function parseOptionalSessionTtl(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!/^\d+$/.test(trimmed)) return Number.NaN;
  return Number.parseInt(trimmed, 10);
}

/** No mode means an explicit, non-persistent preview. Partial configuration fails closed. */
export function readAuthConfig(env: NodeJS.ProcessEnv): AuthConfig | null {
  const keys = [
    "OWNEVERYTHING_AUTH_MODE",
    "OWNEVERYTHING_PUBLIC_URL",
    "OWNEVERYTHING_AUTH_SECRET",
    "OWNEVERYTHING_ORGANIZATION_ID",
    "OWNEVERYTHING_OIDC_DISCOVERY_URL",
    "OWNEVERYTHING_OIDC_CLIENT_ID",
    "OWNEVERYTHING_OIDC_CLIENT_SECRET",
  ];
  if (!keys.some((key) => env[key] !== undefined)) return null;
  const consoleUrl = env["OWNEVERYTHING_CLOUD_CONSOLE_URL"]
    ?.trim()
    .replace(/\/$/, "");
  const consoleSignIn = env["OWNEVERYTHING_CLOUD_CONSOLE_SSO"] === "1";
  const sessionTtlSeconds = parseOptionalSessionTtl(
    env["OWNEVERYTHING_SESSION_TTL_SECONDS"],
  );
  const result = AuthConfig.safeParse({
    mode: env["OWNEVERYTHING_AUTH_MODE"],
    baseURL: env["OWNEVERYTHING_PUBLIC_URL"],
    secret: env["OWNEVERYTHING_AUTH_SECRET"],
    organizationId: env["OWNEVERYTHING_ORGANIZATION_ID"],
    ...(sessionTtlSeconds !== undefined ? { sessionTtlSeconds } : {}),
    ...(env["OWNEVERYTHING_AUTH_MODE"] !== "local"
      ? {
          oidc: {
            discoveryUrl: env["OWNEVERYTHING_OIDC_DISCOVERY_URL"],
            clientId: env["OWNEVERYTHING_OIDC_CLIENT_ID"],
            clientSecret: env["OWNEVERYTHING_OIDC_CLIENT_SECRET"],
          },
        }
      : {}),
    // Sign-in without a console URL is a partial configuration: it fails closed.
    ...(consoleUrl || consoleSignIn
      ? { console: { url: consoleUrl, signIn: consoleSignIn } }
      : {}),
  });
  // Never include secret values in a configuration error.
  if (!result.success)
    throw new Error(
      `Invalid authentication configuration: ${result.error.issues.map((i) => i.path.join(".")).join(", ")}`,
    );
  return result.data;
}
