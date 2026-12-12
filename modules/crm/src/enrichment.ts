import { randomUUID } from "node:crypto";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  CompanyDomain,
  CrmEnrichmentApplyInput,
  CrmEnrichmentJob,
  CrmEnrichmentListInput,
  CrmEnrichmentPort,
  CrmEnrichmentRequestInputSchema,
  type CrmEnrichmentAdapter,
  type CrmEnrichmentOutput,
} from "@owneverything/contracts";
import {
  ActionError,
  companies,
  contacts,
  requireWorkspaceMember,
  safeOutboundFetch,
  validateOutboundUrlSyntax,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { companyProfiles, contactProfiles, crmEnrichmentJobs } from "./schema.ts";
import {
  ensureSystemObject,
  loadAttributeDefinitions,
  syncAttributeValues,
  validateAndMergeCustomAttributes,
} from "./custom-attributes.ts";
import { domainKey, SYSTEM_OBJECT_IDS } from "./records.ts";
import {
  iso,
  publishChanged,
  requireCrmReader,
  requireTargetPermission,
} from "./shared.ts";

const MAX_HTML_BYTES = 131_072; // 128 KB
const FETCH_TIMEOUT_MS = 4000;

function toEnrichmentJob(row: typeof crmEnrichmentJobs.$inferSelect) {
  return CrmEnrichmentJob.parse({
    id: row.id,
    targetKind: row.targetKind,
    targetId: row.targetId,
    domain: row.domain,
    status: row.status,
    attempts: row.attempts,
    error: row.error,
    result: row.result,
    createdAt: iso(row.createdAt),
    completedAt: row.completedAt ? iso(row.completedAt) : null,
  });
}

export function validateHttpOrHttpsUrl(
  rawUrl: string | undefined,
  baseUrl?: string,
): string | undefined {
  if (!rawUrl) return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  try {
    const resolved = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return undefined;
    }
    return resolved.toString();
  } catch {
    return undefined;
  }
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function extractAttr(tag: string, attr: string): string | undefined {
  const re = new RegExp(
    `\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`,
    "i",
  );
  const m = re.exec(tag);
  return m?.[1] ?? m?.[2] ?? m?.[3];
}

export function parseDomainMetadataHtml(
  html: string,
  domain: string,
  baseUrl: string,
): Omit<CrmEnrichmentOutput, "provider" | "domain" | "websiteUrl"> {
  let siteName: string | undefined;
  let description: string | undefined;
  let faviconUrl: string | undefined;

  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const pageTitle = titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1]) : undefined;

  const metaTags = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of metaTags) {
    const prop = extractAttr(tag, "property")?.toLowerCase();
    const name = extractAttr(tag, "name")?.toLowerCase();
    const content = extractAttr(tag, "content");
    if (!content) continue;
    const decoded = decodeHtmlEntities(content);
    if (!decoded) continue;

    if (prop === "og:site_name" && !siteName) {
      siteName = decoded.slice(0, 200);
    } else if (
      (name === "description" || prop === "og:description") &&
      !description
    ) {
      description = decoded.slice(0, 2000);
    }
  }

  const linkTags = html.match(/<link\b[^>]*>/gi) ?? [];
  for (const tag of linkTags) {
    const rel = extractAttr(tag, "rel")?.toLowerCase() ?? "";
    const tokens = rel.split(/\s+/).filter(Boolean);
    if (
      tokens.includes("icon") ||
      tokens.includes("apple-touch-icon") ||
      rel === "shortcut icon"
    ) {
      const href = extractAttr(tag, "href");
      const safe = validateHttpOrHttpsUrl(href, baseUrl);
      if (safe) {
        faviconUrl = safe;
        break;
      }
    }
  }

  const resolvedName = siteName ?? (pageTitle ? pageTitle.slice(0, 200) : undefined);

  return {
    ...(resolvedName ? { name: resolvedName } : {}),
    ...(description ? { description } : {}),
    ...(faviconUrl ? { faviconUrl } : {}),
    ...(siteName ? {} : { customAttributes: {} }),
  };
}

async function readBoundedText(
  res: Response,
  maxBytes = MAX_HTML_BYTES,
): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (remaining <= 0) break;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

export function createBuiltinCrmEnrichmentAdapter(
  options: { fetchFn?: typeof safeOutboundFetch } = {},
): CrmEnrichmentAdapter {
  const fetchFn = options.fetchFn ?? safeOutboundFetch;
  return {
    id: "builtin-domain-metadata",
    async enrich(input) {
      const normalized = domainKey(input.domain);
      const websiteUrl = `https://${normalized}`;
      const res = await fetchFn(websiteUrl, {
        method: "GET",
        headers: {
          accept: "text/html,application/xhtml+xml",
          "user-agent": "OwnEverything-CRM-Enrichment/1.0",
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`Enrichment fetch returned HTTP ${res.status}`);
      }
      const html = await readBoundedText(res, MAX_HTML_BYTES);
      const parsed = parseDomainMetadataHtml(html, normalized, websiteUrl);
      const safeWebsite = validateHttpOrHttpsUrl(websiteUrl) ?? websiteUrl;
      return {
        provider: "builtin-domain-metadata",
        domain: normalized,
        websiteUrl: safeWebsite,
        ...(parsed.faviconUrl ? { faviconUrl: parsed.faviconUrl } : {}),
        ...(parsed.name ? { name: parsed.name } : {}),
        ...(parsed.description ? { description: parsed.description } : {}),
      };
    },
  };
}

export function installEnrichment({
  actions,
  bus,
  ports,
  workers,
}: Parameters<ServerPlugin["install"]>[0]) {
  const defaultAdapter = createBuiltinCrmEnrichmentAdapter();

  actions.register("crm", {
    name: "crm.enrichment.request",
    description:
      "Queue an asynchronous domain enrichment job for a company or contact (no outbound HTTP inside the transaction).",
    permission: "customer:write",
    mutation: true,
    riskTier: "external_effect",
    agentInvocable: false,
    input: CrmEnrichmentRequestInputSchema,
    output: CrmEnrichmentJob,
    authorize: async (input, ctx) => {
      if (ctx.actor.kind === "agent") {
        throw new ActionError("FORBIDDEN", "Managed agents cannot request enrichment");
      }
      if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
      requireTargetPermission(ctx, input.targetKind, true);
    },
    handler: async (input, ctx) => {
      let rawDomain = input.domain;
      if (input.targetKind === "company") {
        const [row] = await ctx.tx
          .select({
            id: companies.id,
            domain: companyProfiles.domain,
          })
          .from(companies)
          .leftJoin(
            companyProfiles,
            and(
              eq(companyProfiles.organizationId, companies.organizationId),
              eq(companyProfiles.companyId, companies.id),
            ),
          )
          .where(
            and(
              eq(companies.organizationId, ctx.organizationId),
              eq(companies.id, input.targetId),
            ),
          );
        if (!row) throw new ActionError("NOT_FOUND", "Company is unavailable");
        rawDomain = rawDomain ?? row.domain ?? undefined;
      } else {
        const [row] = await ctx.tx
          .select({
            id: contacts.id,
            email: contacts.email,
          })
          .from(contacts)
          .where(
            and(
              eq(contacts.organizationId, ctx.organizationId),
              eq(contacts.id, input.targetId),
            ),
          );
        if (!row) throw new ActionError("NOT_FOUND", "Contact is unavailable");
        if (!rawDomain && row.email && row.email.includes("@")) {
          rawDomain = row.email.split("@")[1];
        }
      }

      if (!rawDomain) {
        throw new ActionError(
          "INVALID_INPUT",
          "Provide a domain or email address before requesting enrichment",
        );
      }

      const normalized = domainKey(rawDomain);
      const parsedDomain = CompanyDomain.safeParse(normalized);
      if (!parsedDomain.success) {
        throw new ActionError("INVALID_INPUT", "Invalid domain for enrichment");
      }

      try {
        validateOutboundUrlSyntax(`https://${parsedDomain.data}`, {
          allowHttp: false,
        });
      } catch (err) {
        throw new ActionError(
          "INVALID_INPUT",
          err instanceof Error ? err.message : "Blocked enrichment domain",
        );
      }

      const [active] = await ctx.tx
        .select()
        .from(crmEnrichmentJobs)
        .where(
          and(
            eq(crmEnrichmentJobs.organizationId, ctx.organizationId),
            eq(crmEnrichmentJobs.targetKind, input.targetKind),
            eq(crmEnrichmentJobs.targetId, input.targetId),
            sql`${crmEnrichmentJobs.status} in ('pending', 'running')`,
          ),
        )
        .limit(1);
      if (active) {
        return toEnrichmentJob(active);
      }

      const now = new Date();
      const jobId = randomUUID();
      const [inserted] = await ctx.tx
        .insert(crmEnrichmentJobs)
        .values({
          organizationId: ctx.organizationId,
          id: jobId,
          targetKind: input.targetKind,
          targetId: input.targetId,
          domain: parsedDomain.data,
          status: "pending",
          attempts: 0,
          leaseExpiresAt: null,
          error: null,
          result: null,
          requestedBy: ctx.actor.id,
          createdAt: now,
          completedAt: null,
        })
        .onConflictDoNothing()
        .returning();

      const job =
        inserted ??
        (
          await ctx.tx
            .select()
            .from(crmEnrichmentJobs)
            .where(
              and(
                eq(crmEnrichmentJobs.organizationId, ctx.organizationId),
                eq(crmEnrichmentJobs.targetKind, input.targetKind),
                eq(crmEnrichmentJobs.targetId, input.targetId),
                sql`${crmEnrichmentJobs.status} in ('pending', 'running')`,
              ),
            )
            .limit(1)
        )[0]!;

      await bus.publish(
        {
          id: randomUUID(),
          type: "crm.enrichment.requested",
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          aggregateId: job.id,
          occurredAt: now.toISOString(),
          payload: {
            jobId: job.id,
            targetKind: job.targetKind,
            targetId: job.targetId,
            domain: job.domain,
          },
        },
        { tx: ctx.tx },
      );

      return toEnrichmentJob(job);
    },
  });

  actions.register("crm", {
    name: "crm.enrichment.list",
    description: "List recent enrichment jobs for a company or contact.",
    permission: "customer:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: CrmEnrichmentListInput,
    output: z.array(CrmEnrichmentJob),
    authorize: async (input, ctx) => {
      await requireCrmReader(input, ctx);
      requireTargetPermission(ctx, input.targetKind, false);
    },
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(crmEnrichmentJobs)
        .where(
          and(
            eq(crmEnrichmentJobs.organizationId, ctx.organizationId),
            eq(crmEnrichmentJobs.targetKind, input.targetKind),
            eq(crmEnrichmentJobs.targetId, input.targetId),
          ),
        )
        .orderBy(desc(crmEnrichmentJobs.createdAt))
        .limit(20);
      return rows.map(toEnrichmentJob);
    },
  });

  actions.register("crm", {
    name: "crm.enrichment.apply",
    description:
      "Service-only action invoked by the enrichment worker to persist fetched domain metadata.",
    permission: "customer:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    input: CrmEnrichmentApplyInput,
    output: CrmEnrichmentJob,
    authorize: async (_input, ctx) => {
      if (ctx.actor.kind !== "service") {
        throw new ActionError(
          "FORBIDDEN",
          "Only service principals may apply enrichment results",
        );
      }
    },
    handler: async (input, ctx) => {
      const [job] = await ctx.tx
        .select()
        .from(crmEnrichmentJobs)
        .where(
          and(
            eq(crmEnrichmentJobs.organizationId, ctx.organizationId),
            eq(crmEnrichmentJobs.id, input.jobId),
          ),
        )
        .for("update");
      if (!job) throw new ActionError("NOT_FOUND", "Enrichment job is unavailable");

      if (job.targetKind === "contact" && !ctx.permissions.includes("person:write")) {
        throw new ActionError("FORBIDDEN", "Missing permission: person:write");
      }

      const now = new Date();
      if (!input.ok || !input.output) {
        const [failed] = await ctx.tx
          .update(crmEnrichmentJobs)
          .set({
            status: "failed",
            error: (input.error ?? "Enrichment failed").slice(0, 500),
            leaseExpiresAt: null,
            completedAt: now,
          })
          .where(
            and(
              eq(crmEnrichmentJobs.organizationId, ctx.organizationId),
              eq(crmEnrichmentJobs.id, job.id),
            ),
          )
          .returning();

        await bus.publish(
          {
            id: randomUUID(),
            type: "crm.enrichment.completed",
            organizationId: ctx.organizationId,
            actor: ctx.actor,
            aggregateId: job.id,
            occurredAt: now.toISOString(),
            payload: {
              jobId: job.id,
              targetKind: job.targetKind,
              targetId: job.targetId,
              ok: false,
              error: failed!.error,
            },
          },
          { tx: ctx.tx },
        );
        return toEnrichmentJob(failed!);
      }

      const out = input.output;
      const safeFavicon = validateHttpOrHttpsUrl(out.faviconUrl);

      if (job.targetKind === "company") {
        const [company] = await ctx.tx
          .select()
          .from(companies)
          .where(
            and(
              eq(companies.organizationId, ctx.organizationId),
              eq(companies.id, job.targetId),
            ),
          )
          .for("update");
        if (!company) throw new ActionError("NOT_FOUND", "Target company is unavailable");

        const [profile] = await ctx.tx
          .select()
          .from(companyProfiles)
          .where(
            and(
              eq(companyProfiles.organizationId, ctx.organizationId),
              eq(companyProfiles.companyId, job.targetId),
            ),
          );

        let mergedAttrs = profile?.attributes ?? {};
        const allDefs = await loadAttributeDefinitions(
          ctx.tx,
          ctx.organizationId,
          "object",
          SYSTEM_OBJECT_IDS.company,
          true,
        );
        if (out.customAttributes && Object.keys(out.customAttributes).length) {
          const activeKeys = new Set(
            allDefs.filter((d) => d.archivedAt === null).map((d) => d.key),
          );
          const filteredPatch: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(out.customAttributes)) {
            if (activeKeys.has(k)) filteredPatch[k] = v;
          }
          if (Object.keys(filteredPatch).length) {
            await ensureSystemObject(
              ctx.tx,
              ctx.organizationId,
              SYSTEM_OBJECT_IDS.company,
            );
            const res = await validateAndMergeCustomAttributes(
              ctx.tx,
              ctx.organizationId,
              "object",
              SYSTEM_OBJECT_IDS.company,
              mergedAttrs,
              filteredPatch,
            );
            mergedAttrs = res.merged;
          }
        }

        const nextDomain = profile?.domain ?? (out.domain || job.domain);
        const nextValues = {
          domain: nextDomain,
          domainKey: nextDomain ? domainKey(nextDomain) : null,
          industry: profile?.industry ?? out.industry ?? null,
          sizeBand: profile?.sizeBand ?? out.sizeBand ?? null,
          description: out.description ?? profile?.description ?? null,
          faviconUrl: safeFavicon ?? profile?.faviconUrl ?? null,
          enrichedAt: now,
          attributes: mergedAttrs,
        };

        await ctx.tx
          .insert(companyProfiles)
          .values({
            organizationId: ctx.organizationId,
            companyId: job.targetId,
            ...nextValues,
          })
          .onConflictDoUpdate({
            target: [companyProfiles.organizationId, companyProfiles.companyId],
            set: nextValues,
          });

        const [bumped] = await ctx.tx
          .update(companies)
          .set({ version: company.version + 1 })
          .where(
            and(
              eq(companies.organizationId, ctx.organizationId),
              eq(companies.id, job.targetId),
            ),
          )
          .returning({ version: companies.version });

        await syncAttributeValues(
          ctx.tx,
          ctx.organizationId,
          "company",
          job.targetId,
          allDefs,
          mergedAttrs,
        );
        await publishChanged(bus, ctx, "company", {
          id: job.targetId,
          version: bumped!.version,
        });
      } else {
        const [contact] = await ctx.tx
          .select()
          .from(contacts)
          .where(
            and(
              eq(contacts.organizationId, ctx.organizationId),
              eq(contacts.id, job.targetId),
            ),
          )
          .for("update");
        if (!contact) throw new ActionError("NOT_FOUND", "Target contact is unavailable");

        const [profile] = await ctx.tx
          .select()
          .from(contactProfiles)
          .where(
            and(
              eq(contactProfiles.organizationId, ctx.organizationId),
              eq(contactProfiles.contactId, job.targetId),
            ),
          );

        let mergedAttrs = profile?.attributes ?? {};
        const allDefs = await loadAttributeDefinitions(
          ctx.tx,
          ctx.organizationId,
          "object",
          SYSTEM_OBJECT_IDS.contact,
          true,
        );
        if (out.customAttributes && Object.keys(out.customAttributes).length) {
          const activeKeys = new Set(
            allDefs.filter((d) => d.archivedAt === null).map((d) => d.key),
          );
          const filteredPatch: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(out.customAttributes)) {
            if (activeKeys.has(k)) filteredPatch[k] = v;
          }
          if (Object.keys(filteredPatch).length) {
            await ensureSystemObject(
              ctx.tx,
              ctx.organizationId,
              SYSTEM_OBJECT_IDS.contact,
            );
            const res = await validateAndMergeCustomAttributes(
              ctx.tx,
              ctx.organizationId,
              "object",
              SYSTEM_OBJECT_IDS.contact,
              mergedAttrs,
              filteredPatch,
            );
            mergedAttrs = res.merged;
          }
        }

        const nextValues = {
          title: profile?.title ?? out.title ?? null,
          enrichedAt: now,
          attributes: mergedAttrs,
        };

        await ctx.tx
          .insert(contactProfiles)
          .values({
            organizationId: ctx.organizationId,
            contactId: job.targetId,
            ...nextValues,
          })
          .onConflictDoUpdate({
            target: [contactProfiles.organizationId, contactProfiles.contactId],
            set: nextValues,
          });

        const [bumped] = await ctx.tx
          .update(contacts)
          .set({ version: contact.version + 1 })
          .where(
            and(
              eq(contacts.organizationId, ctx.organizationId),
              eq(contacts.id, job.targetId),
            ),
          )
          .returning({ version: contacts.version });

        await syncAttributeValues(
          ctx.tx,
          ctx.organizationId,
          "contact",
          job.targetId,
          allDefs,
          mergedAttrs,
        );
        await publishChanged(bus, ctx, "contact", {
          id: job.targetId,
          version: bumped!.version,
        });
      }

      const storedResult = {
        ...out,
        ...(safeFavicon ? { faviconUrl: safeFavicon } : { faviconUrl: undefined }),
      };

      const [completed] = await ctx.tx
        .update(crmEnrichmentJobs)
        .set({
          status: "completed",
          error: null,
          result: storedResult as Record<string, unknown>,
          leaseExpiresAt: null,
          completedAt: now,
        })
        .where(
          and(
            eq(crmEnrichmentJobs.organizationId, ctx.organizationId),
            eq(crmEnrichmentJobs.id, job.id),
          ),
        )
        .returning();

      await bus.publish(
        {
          id: randomUUID(),
          type: "crm.enrichment.completed",
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          aggregateId: job.id,
          occurredAt: now.toISOString(),
          payload: {
            jobId: job.id,
            targetKind: job.targetKind,
            targetId: job.targetId,
            ok: true,
          },
        },
        { tx: ctx.tx },
      );

      return toEnrichmentJob(completed!);
    },
  });

  workers?.register("crm", {
    id: "enrich",
    description:
      "Polls pending CRM enrichment jobs, fetches domain metadata outside DB transactions, and applies results.",
    idleIntervalMs: 500,
    busyIntervalMs: 50,
    readiness: () => ({ ready: true }),
    async nextWakeAt({ db, organizationId }) {
      const [row] = await db
        .select({
          nextAt: sql<Date | string | null>`min(${crmEnrichmentJobs.leaseExpiresAt})`,
        })
        .from(crmEnrichmentJobs)
        .where(
          and(
            eq(crmEnrichmentJobs.organizationId, organizationId),
            eq(crmEnrichmentJobs.status, "running"),
            isNotNull(crmEnrichmentJobs.leaseExpiresAt),
          ),
        );
      const raw = row?.nextAt;
      if (!raw) return null;
      const parsed = raw instanceof Date ? raw : new Date(raw);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    },
    runOnce: async (workerCtx) => {
      const claimed = await workerCtx.db.transaction(async (tx) => {
        const rows = (await tx.execute(sql`
          select id, target_kind, target_id, domain
          from ${crmEnrichmentJobs}
          where organization_id = ${workerCtx.organizationId}
            and (status = 'pending' or (status = 'running' and lease_expires_at < now()))
          order by created_at asc
          limit 1
          for update skip locked
        `)) as unknown as Array<{
          id: string;
          target_kind: "company" | "contact";
          target_id: string;
          domain: string;
        }>;
        const job = rows[0];
        if (!job) return null;

        const leaseUntil = new Date(Date.now() + 60_000);
        await tx
          .update(crmEnrichmentJobs)
          .set({
            status: "running",
            leaseExpiresAt: leaseUntil,
            attempts: sql`${crmEnrichmentJobs.attempts} + 1`,
          })
          .where(
            and(
              eq(crmEnrichmentJobs.organizationId, workerCtx.organizationId),
              eq(crmEnrichmentJobs.id, job.id),
            ),
          );
        return job;
      });

      if (!claimed) return false;

      let existingName: string | undefined;
      let existingEmail: string | undefined;
      if (claimed.target_kind === "company") {
        const [comp] = await workerCtx.db
          .select({ name: companies.name })
          .from(companies)
          .where(
            and(
              eq(companies.organizationId, workerCtx.organizationId),
              eq(companies.id, claimed.target_id),
            ),
          );
        existingName = comp?.name;
      } else {
        const [ct] = await workerCtx.db
          .select({ displayName: contacts.displayName, email: contacts.email })
          .from(contacts)
          .where(
            and(
              eq(contacts.organizationId, workerCtx.organizationId),
              eq(contacts.id, claimed.target_id),
            ),
          );
        existingName = ct?.displayName;
        existingEmail = ct?.email ?? undefined;
      }

      const adapter = (workerCtx.ports ?? ports)?.get(CrmEnrichmentPort) ?? defaultAdapter;
      const service: Principal = {
        organizationId: workerCtx.organizationId,
        actor: { kind: "service", id: "crm.enrichment" },
        permissions: ["customer:write", "person:write"],
      };

      try {
        const output = await adapter.enrich({
          organizationId: workerCtx.organizationId,
          targetKind: claimed.target_kind,
          targetId: claimed.target_id,
          domain: claimed.domain,
          ...(existingName ? { existingName } : {}),
          ...(existingEmail ? { existingEmail } : {}),
        });
        await workerCtx.runtime.execute(
          "crm.enrichment.apply",
          {
            jobId: claimed.id,
            ok: true,
            output,
          },
          service,
          randomUUID(),
        );
      } catch (err) {
        const message =
          err instanceof Error && err.message.trim()
            ? err.message.trim().slice(0, 500)
            : "Enrichment failed";
        await workerCtx.runtime.execute(
          "crm.enrichment.apply",
          {
            jobId: claimed.id,
            ok: false,
            error: message,
          },
          service,
          randomUUID(),
        );
      }

      return true;
    },
  });
}
