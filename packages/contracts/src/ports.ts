import type {
  CompanySizeBand,
  CrmEnrichmentAdapterKind,
  CrmEnrichmentTargetKind,
  PostalAddress,
} from "./crm.ts";

/**
 * Capability ports (ADR 0023). A port names a capability a plugin may provide
 * for the installation, such as drafting with a model or sending email. It is
 * shaped by the use case that consumes it, never by one vendor's API.
 */
export type PortStability = "experimental" | "stable";

export interface PortDefinition<Adapter> {
  /** Prefixed with the consuming plugin's name, e.g. `remote-plugins.runtime`. */
  readonly key: string;
  /** Experimental until a second real adapter exists; may change additively until then. */
  readonly stability: PortStability;
  /** Type-only marker for the adapter interface; never set at runtime. */
  readonly adapter?: Adapter;
}

export function definePort<Adapter>(
  key: string,
  stability: PortStability,
): PortDefinition<Adapter> {
  if (!/^[a-z][a-z0-9-]*\.[a-z][a-z0-9.-]*$/.test(key))
    throw new Error(`Invalid port key: ${key}`);
  return { key, stability };
}

export interface CrmEnrichmentRequestInput {
  readonly organizationId: string;
  readonly targetKind: CrmEnrichmentTargetKind;
  readonly targetId: string;
  readonly domain: string;
  readonly adapter?: CrmEnrichmentAdapterKind;
  readonly query?: string;
  readonly csvRow?: Readonly<Record<string, string>>;
  readonly existingName?: string;
  readonly existingEmail?: string;
}

export interface CrmEnrichmentOutput {
  readonly provider: string;
  readonly domain: string;
  readonly websiteUrl?: string;
  readonly faviconUrl?: string;
  readonly name?: string;
  readonly description?: string;
  readonly industry?: string;
  readonly sizeBand?: CompanySizeBand;
  readonly phone?: string;
  readonly address?: PostalAddress;
  readonly placeId?: string;
  readonly title?: string;
  readonly customAttributes?: Record<string, unknown>;
}

export interface CrmEnrichmentAdapter {
  readonly id: string;
  enrich(input: CrmEnrichmentRequestInput): Promise<CrmEnrichmentOutput>;
}

export const CrmEnrichmentPort = definePort<CrmEnrichmentAdapter>(
  "crm.enrichment",
  "experimental",
);
