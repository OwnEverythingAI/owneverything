import { randomUUID } from "node:crypto";
import { and, arrayOverlaps, desc, eq, isNull, or, sql } from "drizzle-orm";
import {
  ContactPhone,
  CrmLeadIngestInput,
  CrmLeadIngestResult,
  CrmListEntryChangedPayload,
  type CaptureUtmTouch,
} from "@owneverything/contracts";
import {
  ActionError,
  companies,
  contacts,
  requireWorkspaceMember,
  workspaceRole,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import {
  activities,
  activityRevisions,
  companyProfiles,
  contactCompanyHistory,
  contactProfiles,
  crmListEntries,
  crmLists,
  deals,
  recordLinks,
} from "./schema.ts";
import { currentPipeline } from "./pipeline.ts";
import { domainKey, emailKey, familyOf } from "./records.ts";
import { lockPipeline, publishChanged } from "./shared.ts";

const FREEMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "yahoo.co.uk",
  "yahoo.fr",
  "yahoo.de",
  "hotmail.com",
  "hotmail.co.uk",
  "outlook.com",
  "live.com",
  "msn.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "gmx.com",
  "gmx.net",
  "zoho.com",
  "yandex.com",
  "mail.com",
  "fastmail.com",
  "hey.com",
]);

function sanitizeControlChars(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

function sanitizeOptional(
  value: string | null | undefined,
  maxLen: number,
): string | null {
  if (!value) return null;
  const cleaned = sanitizeControlChars(value).trim();
  return cleaned ? cleaned.slice(0, maxLen) : null;
}

function formatTouchLine(label: string, touch: CaptureUtmTouch): string {
  const parts: string[] = [];
  if (touch.utmSource) parts.push(`source=${sanitizeControlChars(touch.utmSource)}`);
  if (touch.utmMedium) parts.push(`medium=${sanitizeControlChars(touch.utmMedium)}`);
  if (touch.utmCampaign) parts.push(`campaign=${sanitizeControlChars(touch.utmCampaign)}`);
  if (touch.utmTerm) parts.push(`term=${sanitizeControlChars(touch.utmTerm)}`);
  if (touch.utmContent) parts.push(`content=${sanitizeControlChars(touch.utmContent)}`);
  if (touch.landingPath) parts.push(`landing=${sanitizeControlChars(touch.landingPath)}`);
  if (touch.referrer) parts.push(`referrer=${sanitizeControlChars(touch.referrer)}`);
  parts.push(`at=${touch.occurredAt}`);
  return `${label}: ${parts.join(", ")}`;
}

function buildCaptureNoteBody(
  input: ReturnType<typeof CrmLeadIngestInput.parse>,
  normalizedEmail: string,
): string {
  const lines: string[] = [`[Untrusted web capture: ${sanitizeControlChars(input.formSlug)}]`];
  lines.push(`Email: ${normalizedEmail}`);
  const displayName = sanitizeOptional(input.displayName, 200);
  if (displayName) lines.push(`Name: ${displayName}`);
  const companyName = sanitizeOptional(input.companyName, 200);
  if (companyName) lines.push(`Company: ${companyName}`);
  if (input.companyDomain) lines.push(`Company domain: ${domainKey(input.companyDomain)}`);
  const phone = sanitizeOptional(input.phone, 40);
  if (phone) lines.push(`Phone: ${phone}`);
  const title = sanitizeOptional(input.title, 120);
  if (title) lines.push(`Title: ${title}`);
  if (input.firstTouch) lines.push(formatTouchLine("First touch", input.firstTouch));
  if (input.lastTouch) lines.push(formatTouchLine("Last touch", input.lastTouch));
  const noteText = sanitizeOptional(input.noteText, 8000);
  if (noteText) {
    lines.push("");
    lines.push(noteText);
  }
  return lines.join("\n").slice(0, 20000);
}

export function installIngest({
  actions,
  bus,
}: Parameters<ServerPlugin["install"]>[0]) {
  actions.register("crm", {
    name: "crm.lead.ingest",
    description:
      "Idempotently ingest a captured lead into CRM contacts, optional company/list/deal, and timeline without overwriting existing CRM fields.",
    permission: "person:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: false,
    input: CrmLeadIngestInput,
    output: CrmLeadIngestResult,
    touches: (_input, output) => [
      { module: "crm", type: "contact", id: output.contactId },
      output.companyId
        ? { module: "crm", type: "company", id: output.companyId }
        : null,
      output.dealId
        ? { module: "crm", type: "deal", id: output.dealId }
        : null,
    ],
    authorize: async (input, ctx) => {
      if (ctx.actor.kind === "agent") {
        throw new ActionError(
          "FORBIDDEN",
          "Managed agents cannot invoke crm.lead.ingest",
        );
      }
      if (ctx.actor.kind === "user") {
        await requireWorkspaceMember(ctx);
        const role = await workspaceRole(
          ctx.tx,
          ctx.organizationId,
          ctx.actor.id,
        );
        if (role !== "owner" && role !== "editor") {
          throw new ActionError(
            "FORBIDDEN",
            "Only workspace owners, editors, or trusted services may ingest leads",
          );
        }
      } else if (ctx.actor.kind !== "service") {
        throw new ActionError("FORBIDDEN", "Unsupported actor kind");
      }
      if (!ctx.permissions.includes("customer:write")) {
        throw new ActionError("FORBIDDEN", "Missing permission: customer:write");
      }
      if (input.createDeal && !ctx.permissions.includes("deal:write")) {
        throw new ActionError("FORBIDDEN", "Missing permission: deal:write");
      }
    },
    handler: async (input, ctx) => {
      const normalizedEmail = emailKey(input.email);
      const lockKey = JSON.stringify([
        ctx.organizationId,
        "crm.lead.ingest",
        normalizedEmail,
      ]);
      await ctx.tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
      );

      // Deterministic idempotency check by externalSubmissionId via crm_record_links.
      const existingLinks = await ctx.tx
        .select({
          subjectType: recordLinks.subjectType,
          subjectId: recordLinks.subjectId,
        })
        .from(recordLinks)
        .where(
          and(
            eq(recordLinks.organizationId, ctx.organizationId),
            eq(recordLinks.targetModule, input.sourceModule),
            eq(recordLinks.targetType, "submission"),
            eq(recordLinks.targetId, input.externalSubmissionId),
          ),
        );

      const existingContactLink = existingLinks.find(
        (link) => link.subjectType === "contact",
      );
      if (existingContactLink) {
        const contactId = existingContactLink.subjectId;
        const dealLink = existingLinks.find(
          (link) => link.subjectType === "deal",
        );
        const companyLink = existingLinks.find(
          (link) => link.subjectType === "company",
        );
        let resolvedCompanyId: string | null = companyLink?.subjectId ?? null;
        if (!resolvedCompanyId) {
          const [contactRow] = await ctx.tx
            .select({ companyId: contacts.companyId })
            .from(contacts)
            .where(
              and(
                eq(contacts.organizationId, ctx.organizationId),
                eq(contacts.id, contactId),
              ),
            );
          resolvedCompanyId = contactRow?.companyId ?? null;
        }
        let listEntryId: string | null = null;
        if (input.targetListId) {
          const [entryRow] = await ctx.tx
            .select({ id: crmListEntries.id })
            .from(crmListEntries)
            .where(
              and(
                eq(crmListEntries.organizationId, ctx.organizationId),
                eq(crmListEntries.listId, input.targetListId),
                eq(crmListEntries.targetKind, "contact"),
                eq(crmListEntries.targetId, contactId),
              ),
            );
          listEntryId = entryRow?.id ?? null;
        }
        return CrmLeadIngestResult.parse({
          contactId,
          contactCreated: false,
          companyId: resolvedCompanyId,
          companyCreated: false,
          dealId: dealLink?.subjectId ?? null,
          listEntryId,
          alreadyIngested: true,
        });
      }

      const now = new Date();
      const cleanedDisplayName = sanitizeOptional(input.displayName, 200);
      const cleanedCompanyName = sanitizeOptional(input.companyName, 200);
      const cleanedPhone = sanitizeOptional(input.phone, 40);
      const cleanedTitle = sanitizeOptional(input.title, 120);

      // Look up existing unmerged contact by normalized email.
      const [existingContact] = await ctx.tx
        .select({
          id: contacts.id,
          companyId: contacts.companyId,
          displayName: contacts.displayName,
        })
        .from(contacts)
        .leftJoin(
          contactProfiles,
          and(
            eq(contactProfiles.organizationId, contacts.organizationId),
            eq(contactProfiles.contactId, contacts.id),
          ),
        )
        .where(
          and(
            eq(contacts.organizationId, ctx.organizationId),
            isNull(contactProfiles.mergedIntoId),
            or(
              eq(sql`lower(${contacts.email})`, normalizedEmail),
              arrayOverlaps(contactProfiles.emailKeys, [normalizedEmail]),
            ),
          ),
        )
        .orderBy(contacts.id)
        .limit(1);

      // Resolve company from verified email domain match or explicit companyName
      // (never overwriting existing companies or existing contact.companyId,
      // excluding freemail domains, and never trusting unverified companyDomain
      // when it does not match the submitter's own email domain).
      const emailDomainPart = normalizedEmail.split("@")[1] ?? "";
      const emailDomain = emailDomainPart ? domainKey(emailDomainPart) : null;
      const rawDomain = input.companyDomain
        ? domainKey(input.companyDomain)
        : null;
      const nonFreemailDomain =
        rawDomain && !FREEMAIL_DOMAINS.has(rawDomain) ? rawDomain : null;
      const verifiedCompanyDomain =
        nonFreemailDomain && emailDomain === nonFreemailDomain
          ? nonFreemailDomain
          : null;

      let resolvedCompanyId: string | null = existingContact?.companyId ?? null;
      let companyCreated = false;

      if (!resolvedCompanyId && verifiedCompanyDomain) {
        const [existingCompany] = await ctx.tx
          .select({ id: companies.id })
          .from(companies)
          .innerJoin(
            companyProfiles,
            and(
              eq(companyProfiles.organizationId, companies.organizationId),
              eq(companyProfiles.companyId, companies.id),
            ),
          )
          .where(
            and(
              eq(companies.organizationId, ctx.organizationId),
              eq(companyProfiles.domainKey, verifiedCompanyDomain),
            ),
          )
          .orderBy(companies.id)
          .limit(1);
        if (existingCompany) {
          resolvedCompanyId = existingCompany.id;
        }
      }

      if (!resolvedCompanyId && existingContact) {
        const normalizedCompanyName = cleanedCompanyName
          ? cleanedCompanyName.toLowerCase()
          : null;
        const contactDeals = await ctx.tx
          .select({
            companyId: deals.companyId,
            companyName: companies.name,
          })
          .from(deals)
          .innerJoin(
            companies,
            and(
              eq(companies.organizationId, deals.organizationId),
              eq(companies.id, deals.companyId),
            ),
          )
          .where(
            and(
              eq(deals.organizationId, ctx.organizationId),
              eq(deals.contactId, existingContact.id),
            ),
          )
          .orderBy(desc(deals.id));

        const contactLinks = await ctx.tx
          .select({
            targetModule: recordLinks.targetModule,
            targetType: recordLinks.targetType,
            targetId: recordLinks.targetId,
          })
          .from(recordLinks)
          .where(
            and(
              eq(recordLinks.organizationId, ctx.organizationId),
              eq(recordLinks.subjectType, "contact"),
              eq(recordLinks.subjectId, existingContact.id),
            ),
          )
          .orderBy(desc(recordLinks.createdAt), desc(recordLinks.id))
          .limit(50);

        const linkedCompanies: Array<{ companyId: string; companyName: string }> =
          [];
        for (const link of contactLinks) {
          const rows = await ctx.tx
            .select({
              companyId: companies.id,
              companyName: companies.name,
            })
            .from(recordLinks)
            .innerJoin(
              companies,
              and(
                eq(companies.organizationId, recordLinks.organizationId),
                eq(companies.id, recordLinks.subjectId),
              ),
            )
            .where(
              and(
                eq(recordLinks.organizationId, ctx.organizationId),
                eq(recordLinks.subjectType, "company"),
                eq(recordLinks.targetModule, link.targetModule),
                eq(recordLinks.targetType, link.targetType),
                eq(recordLinks.targetId, link.targetId),
              ),
            )
            .orderBy(desc(recordLinks.createdAt), desc(recordLinks.id));
          linkedCompanies.push(...rows);
        }

        const priorCandidates = [...contactDeals, ...linkedCompanies];
        if (priorCandidates.length > 0) {
          if (normalizedCompanyName) {
            const nameMatch = priorCandidates.find(
              (c) => c.companyName.trim().toLowerCase() === normalizedCompanyName,
            );
            if (nameMatch) {
              resolvedCompanyId = nameMatch.companyId;
            }
          } else if (input.createDeal && !verifiedCompanyDomain) {
            resolvedCompanyId = priorCandidates[0]!.companyId;
          }
        }
      }

      if (!resolvedCompanyId && (verifiedCompanyDomain || cleanedCompanyName)) {
        const newCompanyId = randomUUID();
        const companyDisplayName =
          cleanedCompanyName ?? verifiedCompanyDomain ?? normalizedEmail;
        await ctx.tx.insert(companies).values({
          organizationId: ctx.organizationId,
          id: newCompanyId,
          name: companyDisplayName.slice(0, 200),
          attributes: {},
        });
        await ctx.tx.insert(companyProfiles).values({
          organizationId: ctx.organizationId,
          companyId: newCompanyId,
          domain: verifiedCompanyDomain,
          domainKey: verifiedCompanyDomain,
          attributes: {},
        });
        await publishChanged(bus, ctx, "company", {
          id: newCompanyId,
          version: 1,
        });
        resolvedCompanyId = newCompanyId;
        companyCreated = true;
      }

      // Resolve or create contact. NEVER overwrite existing trusted CRM contact fields.
      let contactId: string;
      let contactCreated = false;
      if (existingContact) {
        contactId = existingContact.id;
      } else {
        contactId = randomUUID();
        contactCreated = true;
        const contactDisplayName =
          cleanedDisplayName ??
          (normalizedEmail.split("@")[0] || normalizedEmail).slice(0, 200);
        await ctx.tx.insert(contacts).values({
          organizationId: ctx.organizationId,
          id: contactId,
          displayName: contactDisplayName,
          email: normalizedEmail,
          companyId: resolvedCompanyId,
          attributes: {},
        });
        const validPhone =
          cleanedPhone &&
          ContactPhone.safeParse({ number: cleanedPhone, label: "capture" })
            .success
            ? [{ number: cleanedPhone, label: "capture" }]
            : [];
        await ctx.tx.insert(contactProfiles).values({
          organizationId: ctx.organizationId,
          contactId,
          title: cleanedTitle,
          additionalEmails: [],
          emailKeys: [normalizedEmail],
          phones: validPhone,
          attributes: {},
        });
        if (resolvedCompanyId) {
          await ctx.tx.insert(contactCompanyHistory).values({
            organizationId: ctx.organizationId,
            id: randomUUID(),
            contactId,
            fromCompanyId: null,
            toCompanyId: resolvedCompanyId,
            actor: ctx.actor,
            changedAt: now,
          });
        }
        await publishChanged(bus, ctx, "contact", {
          id: contactId,
          version: 1,
        });
      }

      // Add timeline note tagged as untrusted web capture.
      const activityId = randomUUID();
      const noteBody = buildCaptureNoteBody(input, normalizedEmail);
      const activityContent = { kind: "note" as const, body: noteBody };
      await ctx.tx.insert(activities).values({
        organizationId: ctx.organizationId,
        id: activityId,
        subjectType: "contact",
        subjectId: contactId,
        kind: "note",
        content: activityContent,
        occurredAt: now,
        participantIds: [],
        dueDate: null,
        assigneeId: null,
        author: ctx.actor,
        authorId: ctx.actor.id,
        createdAt: now,
        updatedAt: now,
      });
      await ctx.tx.insert(activityRevisions).values({
        organizationId: ctx.organizationId,
        activityId,
        version: 1,
        content: activityContent,
        editor: ctx.actor,
        editedAt: now,
      });
      await publishChanged(
        bus,
        ctx,
        "activity",
        { id: activityId, version: 1 },
        { subjectType: "contact", subjectId: contactId },
      );

      // Link contact to capture submission for idempotent replay & provenance.
      const contactLinkId = randomUUID();
      await ctx.tx
        .insert(recordLinks)
        .values({
          organizationId: ctx.organizationId,
          id: contactLinkId,
          subjectType: "contact",
          subjectId: contactId,
          targetModule: input.sourceModule,
          targetType: "submission",
          targetId: input.externalSubmissionId,
          origin: "created",
          actor: ctx.actor,
          createdAt: now,
        })
        .onConflictDoNothing();
      await publishChanged(bus, ctx, "link", {
        id: contactLinkId,
        version: 1,
      });

      // Optional target list insertion.
      let listEntryId: string | null = null;
      if (input.targetListId) {
        const [list] = await ctx.tx
          .select()
          .from(crmLists)
          .where(
            and(
              eq(crmLists.organizationId, ctx.organizationId),
              eq(crmLists.id, input.targetListId),
              isNull(crmLists.archivedAt),
            ),
          );
        if (list && list.targetKind === "contact") {
          const [existingEntry] = await ctx.tx
            .select({ id: crmListEntries.id })
            .from(crmListEntries)
            .where(
              and(
                eq(crmListEntries.organizationId, ctx.organizationId),
                eq(crmListEntries.listId, list.id),
                eq(crmListEntries.targetKind, "contact"),
                eq(crmListEntries.targetId, contactId),
              ),
            );
          if (existingEntry) {
            listEntryId = existingEntry.id;
          } else {
            const [maxPos] = await ctx.tx
              .select({
                max: sql<number>`coalesce(max(${crmListEntries.position}), -1)::int`,
              })
              .from(crmListEntries)
              .where(
                and(
                  eq(crmListEntries.organizationId, ctx.organizationId),
                  eq(crmListEntries.listId, list.id),
                ),
              );
            const newEntryId = randomUUID();
            const [insertedEntry] = await ctx.tx
              .insert(crmListEntries)
              .values({
                organizationId: ctx.organizationId,
                id: newEntryId,
                listId: list.id,
                targetKind: "contact",
                targetId: contactId,
                stageOptionId: null,
                attributes: {},
                position: (maxPos?.max ?? -1) + 1,
                createdBy: ctx.actor.id,
                version: 1,
                createdAt: now,
                updatedAt: now,
              })
              .onConflictDoNothing()
              .returning({ id: crmListEntries.id });
            if (insertedEntry) {
              listEntryId = insertedEntry.id;
              await bus.publish(
                {
                  id: randomUUID(),
                  type: "crm.listEntry.changed",
                  organizationId: ctx.organizationId,
                  actor: ctx.actor,
                  aggregateId: listEntryId,
                  occurredAt: now.toISOString(),
                  payload: CrmListEntryChangedPayload.parse({
                    listId: list.id,
                    listName: list.name,
                    entryId: listEntryId,
                    targetKind: "contact",
                    targetId: contactId,
                    change: "added",
                    previousStageOptionId: null,
                    stageOptionId: null,
                  }),
                },
                { tx: ctx.tx },
              );
            } else {
              const [concurrentEntry] = await ctx.tx
                .select({ id: crmListEntries.id })
                .from(crmListEntries)
                .where(
                  and(
                    eq(crmListEntries.organizationId, ctx.organizationId),
                    eq(crmListEntries.listId, list.id),
                    eq(crmListEntries.targetKind, "contact"),
                    eq(crmListEntries.targetId, contactId),
                  ),
                );
              listEntryId = concurrentEntry?.id ?? null;
            }
          }
        }
      }

      // Optional deal creation with fallback company (never mutating existingContact.companyId).
      let dealId: string | null = null;
      let resultCompanyId: string | null =
        existingContact?.companyId ?? resolvedCompanyId ?? null;

      if (input.createDeal) {
        let dealCompanyId = existingContact?.companyId ?? resolvedCompanyId ?? null;
        if (!dealCompanyId) {
          const fallbackCompanyId = randomUUID();
          const fallbackName =
            `Lead: ${cleanedDisplayName ?? normalizedEmail}`.slice(0, 200);
          await ctx.tx.insert(companies).values({
            organizationId: ctx.organizationId,
            id: fallbackCompanyId,
            name: fallbackName,
            attributes: {},
          });
          await ctx.tx.insert(companyProfiles).values({
            organizationId: ctx.organizationId,
            companyId: fallbackCompanyId,
            domain: null,
            domainKey: null,
            attributes: {},
          });
          await publishChanged(bus, ctx, "company", {
            id: fallbackCompanyId,
            version: 1,
          });
          dealCompanyId = fallbackCompanyId;
          resultCompanyId = fallbackCompanyId;
          companyCreated = true;
        }

        await lockPipeline(ctx);
        const { pipeline } = await currentPipeline(ctx.tx, ctx.organizationId);
        const requestedStage = input.dealStageKey
          ? pipeline.stages.find((s) => s.key === input.dealStageKey)
          : undefined;
        const firstOpenStage =
          pipeline.stages.find((s) => s.category === "open") ??
          pipeline.stages[0];
        const stageKey =
          requestedStage?.key ?? firstOpenStage?.key ?? "discovery";
        const stage = familyOf(stageKey);
        const currency = input.dealCurrency ?? "USD";
        const valueMinor = input.dealValueMinor ?? 0;
        const source = (
          sanitizeOptional(input.firstTouch?.utmSource, 80) ??
          `capture:${sanitizeControlChars(input.formSlug)}`
        ).slice(0, 80);
        const dealName = (
          `${cleanedCompanyName ?? cleanedDisplayName ?? normalizedEmail} (${sanitizeControlChars(input.formSlug)})`
        ).slice(0, 200);

        dealId = randomUUID();
        await ctx.tx.insert(deals).values({
          organizationId: ctx.organizationId,
          id: dealId,
          name: dealName,
          companyId: dealCompanyId,
          contactId,
          valueMinor,
          currency,
          stage,
          stageKey,
          ownerId: null,
          expectedCloseDate: null,
          probability: null,
          source,
          lostReason: null,
          attributes: {},
          customAttributes: {},
        });
        await publishChanged(bus, ctx, "deal", {
          id: dealId,
          version: 1,
        });

        const dealLinkId = randomUUID();
        await ctx.tx
          .insert(recordLinks)
          .values({
            organizationId: ctx.organizationId,
            id: dealLinkId,
            subjectType: "deal",
            subjectId: dealId,
            targetModule: input.sourceModule,
            targetType: "submission",
            targetId: input.externalSubmissionId,
            origin: "created",
            actor: ctx.actor,
            createdAt: now,
          })
          .onConflictDoNothing();
        await publishChanged(bus, ctx, "link", {
          id: dealLinkId,
          version: 1,
        });
      }

      if (resultCompanyId) {
        const companyLinkId = randomUUID();
        await ctx.tx
          .insert(recordLinks)
          .values({
            organizationId: ctx.organizationId,
            id: companyLinkId,
            subjectType: "company",
            subjectId: resultCompanyId,
            targetModule: input.sourceModule,
            targetType: "submission",
            targetId: input.externalSubmissionId,
            origin: "linked",
            actor: ctx.actor,
            createdAt: now,
          })
          .onConflictDoNothing();
      }

      return CrmLeadIngestResult.parse({
        contactId,
        contactCreated,
        companyId: resultCompanyId,
        companyCreated,
        dealId,
        listEntryId,
        alreadyIngested: false,
      });
    },
  });
}
