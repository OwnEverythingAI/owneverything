/** The populated preview may only target a fresh, explicitly named local database. */
export function previewConfig(env: Record<string, string | undefined>) {
  const databaseUrl = env["DATABASE_URL"];
  const password = env["OWNEVERYTHING_PREVIEW_PASSWORD"];
  const secret = env["OWNEVERYTHING_AUTH_SECRET"];
  const baseURL = env["OWNEVERYTHING_PUBLIC_URL"];
  if (!databaseUrl || !password || !secret || !baseURL)
    throw new Error(
      "Set DATABASE_URL, OWNEVERYTHING_PREVIEW_PASSWORD, OWNEVERYTHING_AUTH_SECRET and OWNEVERYTHING_PUBLIC_URL",
    );
  const db = new URL(databaseUrl),
    web = new URL(baseURL);
  const local = (hostname: string) =>
    ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
  if (
    !["postgres:", "postgresql:"].includes(db.protocol) ||
    !local(db.hostname) ||
    db.search ||
    db.hash ||
    !/^\/[a-z0-9_]+_preview$/.test(db.pathname)
  )
    throw new Error(
      "Preview data requires a plain local Postgres URL whose database name ends in _preview",
    );
  if (
    !local(web.hostname) ||
    web.protocol !== "http:" ||
    web.username ||
    web.password ||
    web.pathname !== "/" ||
    web.search ||
    web.hash
  )
    throw new Error("Preview URL must be a plain loopback HTTP origin");
  if (password.length < 12 || secret.length < 32)
    throw new Error(
      "Use a preview password of at least 12 characters and an auth secret of at least 32 characters",
    );
  const organizationId = env["OWNEVERYTHING_ORGANIZATION_ID"];
  if (!organizationId || !organizationId.endsWith("-preview"))
    throw new Error("Preview organization must end in -preview");
  return { databaseUrl, password, secret, baseURL: web.origin, organizationId };
}
