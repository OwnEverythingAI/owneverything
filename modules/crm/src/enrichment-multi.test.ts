import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  CompanyRecord,
  ContactRecord,
  CrmEnrichmentJob,
  CrmEnrichmentPort,
  PLUGIN_API_VERSION,
  type CrmEnrichmentAdapter,
} from "@owneverything/contracts";
import {
  ActionError,
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  PluginRegistry,
  PortRegistry,
  PostgresOutboxEventBus,
  WorkerLoopRegistry,
  coreSchema,
  createDb,
  migrateCore,
  runWorkerLoopsOnce,
  setWorkspaceAppEnabled,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { manifest } from "./index.ts";
import {
  GOOGLE_PLACES_FIELD_MASK,
  GOOGLE_PLACES_SEARCH_TEXT_URL,
  createBuiltinCrmEnrichmentAdapter,
  createCsvCrmEnrichmentAdapter,
  createGooglePlacesCrmEnrichmentAdapter,
  createMultiCrmEnrichmentAdapter,
  resolveCrmEnrichmentAdapterKind,
} from "./enrichment-adapters.ts";
import {
  createCrmServerPlugin,
  migrateCrm,
  registerCrmActions,
  serverPlugin,
} from "./server.ts";

test("resolveCrmEnrichmentAdapterKind routes auto deterministically", () => {
  assert.equal(
    resolveCrmEnrichmentAdapterKind({
      adapter: "auto",
      csvRow: { name: "Acme" },
    }),
    "csv",
  );
  assert.equal(
    resolveCrmEnrichmentAdapterKind({
      adapter: "auto",
      query: "Acme Coffee Austin",
    }),
    "google_places",
  );
  assert.equal(
    resolveCrmEnrichmentAdapterKind({
      adapter: "auto",
    }),
    "domain_html",
  );
  assert.equal(
    resolveCrmEnrichmentAdapterKind({
      adapter: "csv",
      query: "ignored",
    }),
    "csv",
  );
  assert.equal(
    resolveCrmEnrichmentAdapterKind({
      adapter: "google_places",
    }),
    "google_places",
  );
});

test("domain_html adapter blocks SSRF targets (literal + DNS rebinding) and parses bounded metadata", async () => {
  const ssrfAdapter = createBuiltinCrmEnrichmentAdapter();
  for (const blocked of [
    "127.0.0.1",
    "localhost",
    "169.254.169.254",
    "10.0.0.5",
    "192.168.1.10",
    "metadata.google.internal",
  ]) {
    await assert.rejects(
      ssrfAdapter.enrich({
        organizationId: "org-1",
        targetKind: "company",
        targetId: randomUUID(),
        domain: blocked,
      }),
      /Blocked|loopback|metadata|private|Invalid domain/i,
    );
  }

  // DNS rebinding / private A-record check via resolveDns
  const dnsBlockedAdapter = createBuiltinCrmEnrichmentAdapter({
    resolveDns: async () => [{ address: "10.20.30.40", family: 4 }],
    fetchFn: async () => {
      throw new Error("fetchFn must not be called for private DNS");
    },
  });
  await assert.rejects(
    dnsBlockedAdapter.enrich({
      organizationId: "org-1",
      targetKind: "company",
      targetId: randomUUID(),
      domain: "rebind.example",
    }),
    /Blocked outbound DNS target/i,
  );

  // Bounded HTML parse with DNS + fetchFn
  const htmlAdapter = createBuiltinCrmEnrichmentAdapter({
    resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchFn: async () =>
      new Response(
        '<html><head><title>Fallback</title><meta property="og:site_name" content="Acme Cloud" /><meta name="description" content="Cloud &amp; Ops" /><link rel="icon" href="/favicon.ico" /></head></html>',
        { status: 200 },
      ),
  });
  const res = await htmlAdapter.enrich({
    organizationId: "org-1",
    targetKind: "company",
    targetId: randomUUID(),
    domain: "acme.example",
  });
  assert.equal(res.provider, "builtin-domain-metadata");
  assert.equal(res.domain, "acme.example");
  assert.equal(res.websiteUrl, "https://acme.example/");
  assert.equal(res.name, "Acme Cloud");
  assert.equal(res.description, "Cloud & Ops");
  assert.equal(res.faviconUrl, "https://acme.example/favicon.ico");
});

test("csv adapter enriches structured fields offline (with domain: null) and neutralizes formula prefixes", async () => {
  const csvAdapter = createCsvCrmEnrichmentAdapter();

  const noDomainOut = await csvAdapter.enrich({
    organizationId: "org-1",
    targetKind: "company",
    targetId: randomUUID(),
    domain: "",
    adapter: "csv",
    csvRow: {
      company_name: "=CMD('calc')Acme Bakery",
      description: "\t+HYPERLINK(\"https://evil.example\")Fresh bread",
      industry: "-Hospitality",
      employees: "45",
      phone: "+1 (512) 555-0199",
      line1: "@123 Main St",
      city: "Austin",
      state: "TX",
      postal_code: "78701",
      country: "US",
      title: "\r=VP Sales",
      website_url: "javascript:alert(1)",
    },
  });

  assert.equal(noDomainOut.provider, "csv");
  assert.equal(noDomainOut.domain, "");
  assert.equal(noDomainOut.websiteUrl, undefined);
  assert.equal(noDomainOut.name, "CMD('calc')Acme Bakery");
  assert.equal(
    noDomainOut.description,
    'HYPERLINK("https://evil.example")Fresh bread',
  );
  assert.equal(noDomainOut.industry, "Hospitality");
  assert.equal(noDomainOut.sizeBand, "11-50");
  assert.equal(noDomainOut.phone, "+1 (512) 555-0199");
  assert.deepEqual(noDomainOut.address, {
    line1: "123 Main St",
    line2: "",
    city: "Austin",
    region: "TX",
    postalCode: "78701",
    country: "US",
  });
  assert.equal(noDomainOut.title, "VP Sales");

  // Formula-like phone payload is stripped while valid +1 phone is preserved
  const formulaPhoneOut = await csvAdapter.enrich({
    organizationId: "org-1",
    targetKind: "company",
    targetId: randomUUID(),
    domain: "",
    adapter: "csv",
    csvRow: {
      domain: "https://www.Northstar.Example/about",
      phone: "=1+1",
      sizeBand: "51-200",
    },
  });
  assert.equal(formulaPhoneOut.domain, "northstar.example");
  assert.equal(formulaPhoneOut.websiteUrl, "https://northstar.example");
  assert.equal(formulaPhoneOut.phone, "1+1");
  assert.equal(formulaPhoneOut.sizeBand, "51-200");

  // Inline RFC-4180 csv cell parsing
  const rfcOut = await csvAdapter.enrich({
    organizationId: "org-1",
    targetKind: "company",
    targetId: randomUUID(),
    domain: "",
    adapter: "csv",
    csvRow: {
      csv: 'name,domain,industry\n"Quoted, Co",quoted.example,Manufacturing',
    },
  });
  assert.equal(rfcOut.name, "Quoted, Co");
  assert.equal(rfcOut.domain, "quoted.example");
  assert.equal(rfcOut.industry, "Manufacturing");
});

test("google_places adapter sends headers, maps fields, filters unsafe websiteUri, and scrubs API key from errors", async () => {
  const syntheticToken = "places-test-token-99887766";
  let capturedUrl = "";
  let capturedInit: RequestInit | undefined;

  const placesAdapter = createGooglePlacesCrmEnrichmentAdapter({
    apiKey: syntheticToken,
    resolveDns: async () => [{ address: "142.250.80.10", family: 4 }],
    fetchFn: async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return new Response(
        JSON.stringify({
          places: [
            {
              id: "ChIJN1t_tDeuEmsRUsoyG83frY4",
              displayName: { text: "Bluebird Roasters", languageCode: "en" },
              internationalPhoneNumber: "+1 512-555-0142",
              nationalPhoneNumber: "(512) 555-0142",
              primaryTypeDisplayName: { text: "Coffee Shop" },
              websiteUri: "https://bluebird.example/menu",
              postalAddress: {
                regionCode: "US",
                postalCode: "78702",
                administrativeArea: "TX",
                locality: "Austin",
                addressLines: ["410 E Cesar Chavez St", "Suite B"],
              },
            },
          ],
        }),
        { status: 200 },
      );
    },
  });

  const result = await placesAdapter.enrich({
    organizationId: "org-1",
    targetKind: "company",
    targetId: randomUUID(),
    domain: "",
    adapter: "google_places",
    query: "Bluebird Roasters Austin",
  });

  assert.equal(capturedUrl, GOOGLE_PLACES_SEARCH_TEXT_URL);
  assert.equal(capturedInit?.method, "POST");
  assert.equal(capturedInit?.redirect, "error");
  const headers = new Headers(capturedInit?.headers);
  assert.equal(headers.get("x-goog-api-key"), syntheticToken);
  assert.equal(headers.get("x-goog-fieldmask"), GOOGLE_PLACES_FIELD_MASK);
  assert.equal(capturedUrl.includes(syntheticToken), false);

  assert.equal(result.provider, "google_places");
  assert.equal(result.placeId, "ChIJN1t_tDeuEmsRUsoyG83frY4");
  assert.equal(result.name, "Bluebird Roasters");
  assert.equal(result.phone, "+1 512-555-0142");
  assert.equal(result.industry, "Coffee Shop");
  assert.equal(result.websiteUrl, "https://bluebird.example/menu");
  assert.equal(result.domain, "bluebird.example");
  assert.deepEqual(result.address, {
    line1: "410 E Cesar Chavez St",
    line2: "Suite B",
    city: "Austin",
    region: "TX",
    postalCode: "78702",
    country: "US",
  });

  // Invalid / SSRF websiteUri filtering + addressComponents fallback
  for (const badUri of [
    "javascript:alert(1)",
    "http://127.0.0.1:8080/admin",
    "http://169.254.169.254/latest/meta-data",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://10.0.0.1/internal",
  ]) {
    const filteredAdapter = createGooglePlacesCrmEnrichmentAdapter({
      apiKey: syntheticToken,
      resolveDns: async () => [{ address: "142.250.80.10", family: 4 }],
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            places: [
              {
                id: "place-safe-1",
                displayName: { text: "Safe Co" },
                websiteUri: badUri,
                addressComponents: [
                  { longText: "100", shortText: "100", types: ["street_number"] },
                  { longText: "Congress Ave", shortText: "Congress Ave", types: ["route"] },
                  { longText: "Austin", shortText: "Austin", types: ["locality"] },
                  {
                    longText: "Texas",
                    shortText: "TX",
                    types: ["administrative_area_level_1"],
                  },
                  { longText: "78701", shortText: "78701", types: ["postal_code"] },
                  { longText: "United States", shortText: "US", types: ["country"] },
                ],
              },
            ],
          }),
          { status: 200 },
        ),
    });
    const out = await filteredAdapter.enrich({
      organizationId: "org-1",
      targetKind: "company",
      targetId: randomUUID(),
      domain: "",
      adapter: "google_places",
      query: "Safe Co Austin",
    });
    assert.equal(out.websiteUrl, undefined, `Expected ${badUri} to be filtered`);
    assert.equal(out.domain, "");
    assert.deepEqual(out.address, {
      line1: "100 Congress Ave",
      line2: "",
      city: "Austin",
      region: "TX",
      postalCode: "78701",
      country: "US",
    });
  }

  // Error scrubbing: API key leaked in HTTP error body or thrown error is scrubbed
  const errorAdapter = createGooglePlacesCrmEnrichmentAdapter({
    apiKey: syntheticToken,
    resolveDns: async () => [{ address: "142.250.80.10", family: 4 }],
    fetchFn: async () =>
      new Response(`Denied for key ${syntheticToken}`, { status: 403 }),
  });
  await assert.rejects(
    errorAdapter.enrich({
      organizationId: "org-1",
      targetKind: "company",
      targetId: randomUUID(),
      domain: "",
      adapter: "google_places",
      query: "Test",
    }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes(syntheticToken), false);
      assert.ok(err.message.includes("[REDACTED]"));
      return true;
    },
  );

  // Private DNS check enforced for google_places
  const ssrfPlaces = createGooglePlacesCrmEnrichmentAdapter({
    apiKey: syntheticToken,
    resolveDns: async () => [{ address: "127.0.0.1", family: 4 }],
    fetchFn: async () => {
      throw new Error("Should not reach fetchFn");
    },
  });
  await assert.rejects(
    ssrfPlaces.enrich({
      organizationId: "org-1",
      targetKind: "company",
      targetId: randomUUID(),
      domain: "",
      adapter: "google_places",
      query: "Test",
    }),
    /Blocked outbound DNS target/i,
  );

  // Multi-adapter routes cleanly
  const multi = createMultiCrmEnrichmentAdapter({
    googlePlaces: {
      apiKey: syntheticToken,
      resolveDns: async () => [{ address: "142.250.80.10", family: 4 }],
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            places: [{ id: "multi-place-1", displayName: { text: "Multi Co" } }],
          }),
          { status: 200 },
        ),
    },
  });
  const routedPlaces = await multi.enrich({
    organizationId: "org-1",
    targetKind: "company",
    targetId: randomUUID(),
    domain: "",
    adapter: "auto",
    query: "Multi Co",
  });
  assert.equal(routedPlaces.provider, "google_places");
  assert.equal(routedPlaces.placeId, "multi-place-1");
});

const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";
const org = `crm-enrich-multi-${randomUUID()}`;
const userId = `user-enrich-${randomUUID()}`;
const memberPrincipal: Principal = {
  organizationId: org,
  actor: { kind: "user", id: userId },
  permissions: manifest.permissions,
};
const servicePrincipal: Principal = {
  organizationId: org,
  actor: { kind: "service", id: "crm.enrichment" },
  permissions: ["customer:write", "person:write"],
};

let connection: ReturnType<typeof createDb>;
let runtime: ActionRuntime;
let workers: WorkerLoopRegistry;

before(async () => {
  if (!url) return;
  connection = createDb(url);
  await migrateCore(connection.db);
  await migrateCrm(connection.db);
  await setWorkspaceAppEnabled(connection.db, org, "crm", true);
  const now = new Date();
  await connection.db
    .insert(coreSchema.user)
    .values({
      id: userId,
      name: "Enrich Test User",
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing();
  await connection.db
    .insert(coreSchema.memberships)
    .values({
      organizationId: org,
      userId,
      role: "owner",
    })
    .onConflictDoNothing();

  // Also ensure createCrmServerPlugin and serverPlugin expose matching manifests
  const configuredPlugin = createCrmServerPlugin({
    googlePlacesApiKey: "test-configured-key",
  });
  assert.equal(configuredPlugin.manifest.name, serverPlugin.manifest.name);

  const plugins = new PluginRegistry();
  plugins.register(manifest);
  const actions = new ActionRegistry(plugins);
  const attributes = new AttributeRegistry(plugins);
  const bus = new PostgresOutboxEventBus(connection.db);
  const ports = new PortRegistry(plugins);
  workers = new WorkerLoopRegistry(plugins);
  registerCrmActions(actions, attributes, bus, { workers, ports });
  runtime = new ActionRuntime(connection.db, actions);
});

after(async () => {
  if (connection) await connection.close();
});

test(
  "DB integration: CSV offline enrichment without domain, Google Places request validation, and strictly non-overwrite apply",
  { skip },
  async () => {
    // 1. Company with no domain can run CSV enrichment offline via auto/csv
    const blankCompany = CompanyRecord.parse(
      await runtime.execute(
        "crm.company.create",
        { name: "Offline CSV Co" },
        memberPrincipal,
        randomUUID(),
      ),
    );

    // domain_html without domain fails
    await assert.rejects(
      runtime.execute(
        "crm.enrichment.request",
        {
          targetKind: "company",
          targetId: blankCompany.id,
          adapter: "domain_html",
        },
        memberPrincipal,
        randomUUID(),
      ),
      (err: unknown) =>
        err instanceof ActionError && err.code === "INVALID_INPUT",
    );

    // google_places without query or domain fails
    await assert.rejects(
      runtime.execute(
        "crm.enrichment.request",
        {
          targetKind: "company",
          targetId: blankCompany.id,
          adapter: "google_places",
        },
        memberPrincipal,
        randomUUID(),
      ),
      (err: unknown) =>
        err instanceof ActionError && err.code === "INVALID_INPUT",
    );

    // csv without csvRow or domain fails
    await assert.rejects(
      runtime.execute(
        "crm.enrichment.request",
        {
          targetKind: "company",
          targetId: blankCompany.id,
          adapter: "csv",
        },
        memberPrincipal,
        randomUUID(),
      ),
      (err: unknown) =>
        err instanceof ActionError && err.code === "INVALID_INPUT",
    );

    // csv with csvRow and domain: null succeeds and runs via worker
    const csvJob = CrmEnrichmentJob.parse(
      await runtime.execute(
        "crm.enrichment.request",
        {
          targetKind: "company",
          targetId: blankCompany.id,
          adapter: "auto",
          csvRow: {
            industry: "=Logistics",
            sizeBand: "51-200",
            phone: "+1 555 0101",
            city: "Denver",
            region: "CO",
            country: "US",
            description: "Freight automation",
          },
        },
        memberPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(csvJob.adapter, "csv");
    assert.equal(csvJob.domain, null);

    const runRes = await runWorkerLoopsOnce(
      {
        db: connection.db,
        runtime,
        ports: new PortRegistry(new PluginRegistry()),
        organizationId: org,
        signal: new AbortController().signal,
      },
      workers.list(),
    );
    assert.equal(runRes[0]?.status, "ran");

    const updatedBlank = CompanyRecord.parse(
      await runtime.execute(
        "crm.company.get",
        { id: blankCompany.id },
        memberPrincipal,
      ),
    );
    assert.equal(updatedBlank.domain, null);
    assert.equal(updatedBlank.industry, "Logistics");
    assert.equal(updatedBlank.sizeBand, "51-200");
    assert.equal(updatedBlank.phone, "+1 555 0101");
    assert.equal(updatedBlank.description, "Freight automation");
    assert.deepEqual(updatedBlank.address, {
      line1: "",
      line2: "",
      city: "Denver",
      region: "CO",
      postalCode: "",
      country: "US",
    });

    // 2. Strictly non-overwrite apply: existing trusted fields are NEVER overwritten
    const trustedCompany = CompanyRecord.parse(
      await runtime.execute(
        "crm.company.create",
        {
          name: "Trusted Co",
          domain: "trusted.example",
          industry: "Trusted Industry",
          sizeBand: "11-50",
          phone: "+1 555 0100",
          placeId: "trusted-place-id",
          description: "Trusted Description",
          address: {
            line1: "1 Trusted Way",
            line2: "",
            city: "Boston",
            region: "MA",
            postalCode: "02101",
            country: "US",
          },
        },
        memberPrincipal,
        randomUUID(),
      ),
    );

    const noOverwriteJob = CrmEnrichmentJob.parse(
      await runtime.execute(
        "crm.enrichment.request",
        {
          targetKind: "company",
          targetId: trustedCompany.id,
          adapter: "google_places",
          query: "Trusted Co Boston",
        },
        memberPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(noOverwriteJob.adapter, "google_places");
    assert.equal(noOverwriteJob.query, "Trusted Co Boston");

    await runtime.execute(
      "crm.enrichment.apply",
      {
        jobId: noOverwriteJob.id,
        ok: true,
        output: {
          provider: "google_places",
          domain: "spoofed.example",
          industry: "Spoofed Industry",
          sizeBand: "5001+",
          phone: "+1 999 9999",
          placeId: "spoofed-place-id",
          description: "Spoofed Description",
          faviconUrl: "https://trusted.example/new-icon.png",
          address: {
            line1: "999 Spoofed Blvd",
            line2: "",
            city: "Nowhere",
            region: "CA",
            postalCode: "90001",
            country: "US",
          },
        },
      },
      servicePrincipal,
      randomUUID(),
    );

    const reloadedTrusted = CompanyRecord.parse(
      await runtime.execute(
        "crm.company.get",
        { id: trustedCompany.id },
        memberPrincipal,
      ),
    );
    assert.equal(reloadedTrusted.domain, "trusted.example");
    assert.equal(reloadedTrusted.industry, "Trusted Industry");
    assert.equal(reloadedTrusted.sizeBand, "11-50");
    assert.equal(reloadedTrusted.phone, "+1 555 0100");
    assert.equal(reloadedTrusted.placeId, "trusted-place-id");
    assert.equal(reloadedTrusted.description, "Trusted Description");
    assert.equal(reloadedTrusted.address?.line1, "1 Trusted Way");
    // Only previously null faviconUrl was filled
    assert.equal(
      reloadedTrusted.faviconUrl,
      "https://trusted.example/new-icon.png",
    );

    // Contact non-overwrite for title
    const trustedContact = ContactRecord.parse(
      await runtime.execute(
        "crm.contact.create",
        {
          displayName: "Trusted Lead",
          email: "lead@trusted.example",
          title: "CEO",
        },
        memberPrincipal,
        randomUUID(),
      ),
    );
    const contactJob = CrmEnrichmentJob.parse(
      await runtime.execute(
        "crm.enrichment.request",
        {
          targetKind: "contact",
          targetId: trustedContact.id,
          adapter: "csv",
          csvRow: { title: "Intern" },
        },
        memberPrincipal,
        randomUUID(),
      ),
    );
    await runtime.execute(
      "crm.enrichment.apply",
      {
        jobId: contactJob.id,
        ok: true,
        output: {
          provider: "csv",
          domain: "trusted.example",
          title: "Intern",
        },
      },
      servicePrincipal,
      randomUUID(),
    );
    const reloadedContact = ContactRecord.parse(
      await runtime.execute(
        "crm.contact.get",
        { id: trustedContact.id },
        memberPrincipal,
      ),
    );
    assert.equal(reloadedContact.title, "CEO");
  },
);

test(
  "DB integration: PortRegistry CrmEnrichmentPort override takes precedence over built-in adapters",
  { skip },
  async () => {
    const plugins = new PluginRegistry();
    plugins.register(manifest);
    const overrideManifest: ServerPlugin["manifest"] = {
      name: "test-enrich-override",
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: [],
      publishes: [],
      subscribes: [],
      actions: [],
      provides: [CrmEnrichmentPort.key],
    };
    plugins.register(overrideManifest);

    const ports = new PortRegistry(plugins);
    const overrideAdapter: CrmEnrichmentAdapter = {
      id: "custom-port-override",
      async enrich(input) {
        return {
          provider: "custom-port-override",
          domain: input.domain,
          description: `Override:${input.adapter ?? "none"}:${input.query ?? ""}`,
        };
      },
    };
    ports.provide("test-enrich-override", CrmEnrichmentPort, overrideAdapter);

    const actions = new ActionRegistry(plugins);
    const attributes = new AttributeRegistry(plugins);
    const bus = new PostgresOutboxEventBus(connection.db);
    const localWorkers = new WorkerLoopRegistry(plugins);
    registerCrmActions(actions, attributes, bus, {
      workers: localWorkers,
      ports,
    });
    const localRuntime = new ActionRuntime(connection.db, actions);

    const company = CompanyRecord.parse(
      await localRuntime.execute(
        "crm.company.create",
        { name: "Port Override Co" },
        memberPrincipal,
        randomUUID(),
      ),
    );
    CrmEnrichmentJob.parse(
      await localRuntime.execute(
        "crm.enrichment.request",
        {
          targetKind: "company",
          targetId: company.id,
          adapter: "google_places",
          query: "Port Override Query",
        },
        memberPrincipal,
        randomUUID(),
      ),
    );

    const overrideRes = await runWorkerLoopsOnce(
      {
        db: connection.db,
        runtime: localRuntime,
        ports,
        organizationId: org,
        signal: new AbortController().signal,
      },
      localWorkers.list(),
    );
    assert.equal(overrideRes[0]?.status, "ran");

    const reloaded = CompanyRecord.parse(
      await localRuntime.execute(
        "crm.company.get",
        { id: company.id },
        memberPrincipal,
      ),
    );
    assert.equal(
      reloaded.description,
      "Override:google_places:Port Override Query",
    );
  },
);
