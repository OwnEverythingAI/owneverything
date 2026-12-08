import { z } from "zod";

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
    oidc: z
      .object({
        discoveryUrl: secureUrl,
        clientId: z.string().min(1),
        clientSecret: z.string().min(1),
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
  });
export type AuthConfig = z.infer<typeof AuthConfig>;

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
  const result = AuthConfig.safeParse({
    mode: env["OWNEVERYTHING_AUTH_MODE"],
    baseURL: env["OWNEVERYTHING_PUBLIC_URL"],
    secret: env["OWNEVERYTHING_AUTH_SECRET"],
    organizationId: env["OWNEVERYTHING_ORGANIZATION_ID"],
    ...(env["OWNEVERYTHING_AUTH_MODE"] !== "local"
      ? {
          oidc: {
            discoveryUrl: env["OWNEVERYTHING_OIDC_DISCOVERY_URL"],
            clientId: env["OWNEVERYTHING_OIDC_CLIENT_ID"],
            clientSecret: env["OWNEVERYTHING_OIDC_CLIENT_SECRET"],
          },
        }
      : {}),
  });
  // Never include secret values in a configuration error.
  if (!result.success)
    throw new Error(
      `Invalid authentication configuration: ${result.error.issues.map((i) => i.path.join(".")).join(", ")}`,
    );
  return result.data;
}
