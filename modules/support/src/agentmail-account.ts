import { z } from "zod";
import {
  EmailWebhookSigningSecret,
  type DiscoveredEmailDomain,
  type DiscoveredEmailInbox,
  type EmailConnectionFailureCode,
  type EmailConnectionProvider,
} from "@owneverything/contracts";

/**
 * AgentMail account administration for workspace email connections
 * (ADR 0089): which inboxes and domains a key can see, and the one webhook a
 * workspace receives its events on. Plain `fetch`, no SDK. Shapes follow the
 * public documentation:
 *
 * - inboxes: https://docs.agentmail.to/api-reference/inboxes/list
 * - domains: https://docs.agentmail.to/api-reference/domains/list and `/get`
 * - webhooks: https://docs.agentmail.to/api-reference/webhooks/create, `/list`,
 *   `/get`, `/update` and `/delete`
 *
 * Every request goes to the operator's configured base URL, never follows a
 * redirect, is bounded in time and size, and reports a failure as a code from
 * a fixed list. Provider text is never returned: it can quote a request.
 */
const DEFAULT_BASE_URL = "https://api.agentmail.to";
const MAX_RESPONSE = 256 * 1024;
const PAGE_SIZE = 100;
/** Three pages of inboxes or webhooks is far past what one workspace wires. */
const MAX_PAGES = 3;
/** The domain list carries no status, so each of these costs one more request. */
const MAX_DOMAIN_DETAILS = 10;
/** Domain status is a hint beside the inbox list; it never holds up connecting. */
const DOMAIN_DETAIL_BUDGET_MS = 5_000;

export interface AgentMailAccountOptions {
  /** Another AgentMail region, such as `https://api.agentmail.eu`. */
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

type Failure = EmailConnectionFailureCode | "not_found";
type Answer = { ok: true; body: unknown } | { ok: false; code: Failure };

const ErrorBody = z.object({ code: z.string().max(100).optional() });

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE) {
        await reader.cancel();
        return undefined;
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    return undefined;
  }
}

/** A path segment that cannot step to another endpoint once encoded. */
function segment(value: string): string | null {
  if (!value || value === "." || value === ".." || value.length > 320)
    return null;
  return encodeURIComponent(value);
}

/** The same address however the provider or this server wrote it. */
function sameUrl(left: string, right: string): boolean {
  try {
    return new URL(left).href === new URL(right).href;
  } catch {
    return false;
  }
}

const Inbox = z.object({
  inbox_id: z.string().min(1).max(320),
  email: z.string().max(320).nullish(),
  display_name: z.string().max(1000).nullish(),
});
const DomainItem = z.object({
  domain_id: z.string().min(1).max(320),
  domain: z.string().min(1).max(253),
});
const DomainDetail = z.object({
  status: z.string().max(40).optional(),
  records: z
    .array(z.object({ status: z.string().max(40).optional() }))
    .max(200)
    .optional(),
});
const WebhookItem = z.object({
  webhook_id: z.string().min(1).max(320),
  url: z.string().max(2048),
  enabled: z.boolean().optional(),
  client_id: z.string().max(500).nullish(),
  event_types: z.array(z.string().max(100)).max(100).nullish(),
  inbox_ids: z.array(z.string()).max(100).nullish(),
  pod_ids: z.array(z.string()).max(100).nullish(),
});
const WebhookDetail = WebhookItem.extend({
  secret: z.string().max(500).optional(),
});
const page = <Item extends z.ZodType>(key: string, item: Item) =>
  z.object({
    [key]: z.array(item).max(1000),
    next_page_token: z.string().max(2000).nullish(),
  });

const looksLikeAddress = (value: string) =>
  /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value) && value.length <= 254;

function domainStatus(value: string | undefined): DiscoveredEmailDomain["status"] {
  switch (value?.toUpperCase()) {
    case "VERIFIED":
      return "verified";
    case "FAILED":
    case "INVALID":
      return "failed";
    case "NOT_STARTED":
    case "PENDING":
    case "VERIFYING":
      return "pending";
    default:
      return "unknown";
  }
}

export function agentMailAccount(
  options: AgentMailAccountOptions = {},
): EmailConnectionProvider {
  const base = new URL(options.baseUrl ?? DEFAULT_BASE_URL);
  // A key is only ever sent over TLS; plain HTTP is for a local test double.
  // An installation configured otherwise still starts, and every call fails.
  const secure =
    base.protocol === "https:" ||
    (base.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname));
  const fetcher = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;

  async function call(
    apiKey: string,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    init: { body?: unknown; signal?: AbortSignal | undefined } = {},
  ): Promise<Answer> {
    if (!secure) return { ok: false, code: "request_failed" };
    const timeout = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await fetcher(new URL(path, base), {
        method,
        redirect: "error",
        signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
          ...(init.body !== undefined
            ? { "Content-Type": "application/json" }
            : {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
    } catch {
      return { ok: false, code: "request_failed" };
    }
    if (response.ok) {
      if (method === "DELETE") {
        await response.body?.cancel().catch(() => undefined);
        return { ok: true, body: undefined };
      }
      const body = await boundedJson(response).catch(() => undefined);
      return body === undefined
        ? { ok: false, code: "invalid_response" }
        : { ok: true, body };
    }
    if (response.status === 403) {
      // The only place the provider's body is read on a failure, and only its
      // machine code: a plan limit reads differently from a missing grant.
      const parsed = ErrorBody.safeParse(
        await boundedJson(response).catch(() => undefined),
      );
      return {
        ok: false,
        code:
          parsed.success && parsed.data.code === "limit_exceeded"
            ? "limit_exceeded"
            : "missing_permission",
      };
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 401) return { ok: false, code: "unauthorized" };
    if (response.status === 404) return { ok: false, code: "not_found" };
    if (response.status === 429) return { ok: false, code: "rate_limited" };
    if (response.status >= 500)
      return { ok: false, code: "provider_unavailable" };
    return { ok: false, code: "invalid_request" };
  }

  /** Every item of a paged list, up to `MAX_PAGES`, or the first failure. */
  async function list<Item extends z.ZodType>(
    apiKey: string,
    path: string,
    key: string,
    item: Item,
    signal: AbortSignal | undefined,
  ): Promise<
    | { ok: true; items: z.infer<Item>[]; truncated: boolean }
    | { ok: false; code: Failure }
  > {
    const shape = page(key, item);
    const items: z.infer<Item>[] = [];
    let token: string | null = null;
    for (let index = 0; index < MAX_PAGES; index += 1) {
      const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (token) query.set("page_token", token);
      const answer = await call(apiKey, "GET", `${path}?${query}`, { signal });
      if (!answer.ok) return answer;
      const parsed = shape.safeParse(answer.body);
      if (!parsed.success) return { ok: false, code: "invalid_response" };
      const data = parsed.data as {
        next_page_token?: string | null;
      } & Record<string, unknown>;
      items.push(...(data[key] as z.infer<Item>[]));
      token = data.next_page_token ?? null;
      if (!token) return { ok: true, items, truncated: false };
    }
    return { ok: true, items, truncated: true };
  }

  const external = (code: Failure): EmailConnectionFailureCode =>
    code === "not_found" ? "invalid_request" : code;
  const keyOf = (credentials: Readonly<Record<string, string>>) => {
    const apiKey = credentials["apiKey"];
    return apiKey && /^[\x21-\x7e]{1,500}$/.test(apiKey) ? apiKey : null;
  };

  return {
    provider: "agentmail",
    async discover({ credentials, signal }) {
      const apiKey = keyOf(credentials);
      if (!apiKey) return { ok: false, code: "invalid_request" };
      const [inboxes, domains] = await Promise.all([
        list(apiKey, "/v0/inboxes", "inboxes", Inbox, signal),
        list(apiKey, "/v0/domains", "domains", DomainItem, signal),
      ]);
      // A key that may not list inboxes is still a working key: the owner
      // types the address. Anything else leaves the key unproven.
      if (!inboxes.ok && inboxes.code !== "missing_permission")
        return { ok: false, code: external(inboxes.code) };
      const inboxItems: DiscoveredEmailInbox[] = inboxes.ok
        ? inboxes.items.slice(0, 300).map((inbox) => {
            const address = inbox.email ?? inbox.inbox_id;
            return {
              inboxId: inbox.inbox_id,
              email: looksLikeAddress(address) ? address.toLowerCase() : null,
              displayName: inbox.display_name?.slice(0, 200) || null,
            };
          })
        : [];

      const domainItems: DiscoveredEmailDomain[] = [];
      if (domains.ok) {
        const budget = AbortSignal.timeout(DOMAIN_DETAIL_BUDGET_MS);
        const detailSignal = signal ? AbortSignal.any([signal, budget]) : budget;
        const listed = domains.items.slice(0, 100);
        const details = await Promise.all(
          listed.map(async (domain, index) => {
            const id = segment(domain.domain_id);
            if (index >= MAX_DOMAIN_DETAILS || !id) return null;
            const detail = await call(apiKey, "GET", `/v0/domains/${id}`, {
              signal: detailSignal,
            });
            const parsed = detail.ok
              ? DomainDetail.safeParse(detail.body)
              : null;
            return parsed?.success ? parsed.data : null;
          }),
        );
        for (const [index, domain] of listed.entries()) {
          const detail = details[index];
          domainItems.push({
            domainId: domain.domain_id,
            domain: domain.domain.toLowerCase(),
            status: detail ? domainStatus(detail.status) : "unknown",
            missingRecords: detail
              ? Math.min(
                  100,
                  (detail.records ?? []).filter(
                    (record) => record.status?.toUpperCase() !== "VALID",
                  ).length,
                )
              : 0,
          });
        }
      }
      return {
        ok: true,
        inboxes: {
          status: inboxes.ok ? "ok" : "error",
          code: inboxes.ok ? null : external(inboxes.code),
          items: inboxItems,
          truncated: inboxes.ok
            ? inboxes.truncated || inboxes.items.length > 300
            : false,
        },
        domains: {
          status: domains.ok ? "ok" : "error",
          code: domains.ok ? null : external(domains.code),
          items: domainItems,
          truncated: domains.ok
            ? domains.truncated || domains.items.length > 100
            : false,
        },
      };
    },

    async ensureWebhook({
      credentials,
      url,
      eventTypes,
      clientId,
      knownWebhookId,
      signal,
    }) {
      const apiKey = keyOf(credentials);
      if (!apiKey || eventTypes.length === 0)
        return { ok: false, code: "invalid_request" };
      let target: URL;
      try {
        target = new URL(url);
      } catch {
        return { ok: false, code: "invalid_request" };
      }
      if (target.protocol !== "https:" || target.username || target.password)
        return { ok: false, code: "invalid_request" };

      const existing = await list(
        apiKey,
        "/v0/webhooks",
        "webhooks",
        WebhookItem,
        signal,
      );
      if (!existing.ok) return { ok: false, code: external(existing.code) };
      // A list that was not read to its end cannot rule out a duplicate.
      if (existing.truncated) return { ok: false, code: "webhook_conflict" };

      const mine = (webhook: z.infer<typeof WebhookItem>) =>
        webhook.client_id === clientId ||
        (!!knownWebhookId && webhook.webhook_id === knownWebhookId);
      // Somebody else's webhook to this address is theirs: creating a second
      // would deliver everything twice, and changing theirs is not ours to do.
      if (
        existing.items.some(
          (webhook) => !mine(webhook) && sameUrl(webhook.url, target.href),
        )
      )
        return { ok: false, code: "webhook_conflict" };

      const owned = existing.items.find(
        (webhook) => mine(webhook) && sameUrl(webhook.url, target.href),
      );
      const wanted = [...new Set(eventTypes)];
      const exactly = (types: readonly string[] | null | undefined) => {
        const have = new Set(types ?? []);
        return (
          have.size === wanted.length && wanted.every((type) => have.has(type))
        );
      };
      /**
       * The provider's own word on one webhook, checked against everything
       * this workspace relies on. The list is only a way to find candidates.
       * `recorded` is true for a webhook whose ID this workspace holds from
       * creating it; any other must carry this workspace's name itself.
       */
      const settled = (
        body: unknown,
        webhookId: string,
        recorded: boolean,
      ):
        | { ok: true; detail: z.infer<typeof WebhookDetail> }
        | { ok: false; code: Failure } => {
        const detail = WebhookDetail.safeParse(body);
        if (
          !detail.success ||
          detail.data.webhook_id !== webhookId ||
          !sameUrl(detail.data.url, target.href)
        )
          return { ok: false, code: "invalid_response" };
        const named = detail.data.client_id === clientId;
        if (
          detail.data.inbox_ids?.length ||
          detail.data.pod_ids?.length ||
          (detail.data.client_id ? !named : !recorded)
        )
          return { ok: false, code: "webhook_conflict" };
        return { ok: true, detail: detail.data };
      };
      /** Enabled, and subscribed to exactly these events: stated, not assumed. */
      const confirmed = (detail: z.infer<typeof WebhookDetail>) =>
        detail.enabled === true && exactly(detail.event_types);
      const read = async (webhookId: string, recorded: boolean) => {
        const id = segment(webhookId);
        if (!id) return { ok: false as const, code: "invalid_response" as Failure };
        const answer = await call(apiKey, "GET", `/v0/webhooks/${id}`, {
          signal,
        });
        return answer.ok ? settled(answer.body, webhookId, recorded) : answer;
      };
      const usable = (
        webhookId: string,
        detail: z.infer<typeof WebhookDetail>,
        outcome: "created" | "reused",
      ) => {
        const secret = EmailWebhookSigningSecret.safeParse(detail.secret);
        if (!secret.success)
          return { ok: false as const, code: "invalid_response" as const };
        return {
          ok: true as const,
          outcome,
          webhookId,
          secret: secret.data,
          eventTypes: wanted,
        };
      };

      if (owned) {
        // Narrowed to some inboxes or pods since it was made: it would miss
        // the rest, and widening it is a decision for whoever narrowed it.
        if (owned.inbox_ids?.length || owned.pod_ids?.length)
          return { ok: false, code: "webhook_conflict" };
        const recorded =
          !!knownWebhookId && owned.webhook_id === knownWebhookId;
        let current = await read(owned.webhook_id, recorded);
        if (!current.ok) return { ok: false, code: external(current.code) };
        // Exactly these events and no others: an extra subscription, such as
        // mail the provider flagged as spam, is removed, not kept.
        if (!confirmed(current.detail)) {
          const id = segment(owned.webhook_id)!;
          const patched = await call(apiKey, "PATCH", `/v0/webhooks/${id}`, {
            signal,
            body: {
              ...(exactly(current.detail.event_types)
                ? {}
                : { event_types: wanted }),
              ...(current.detail.enabled === true ? {} : { enabled: true }),
            },
          });
          if (!patched.ok) return { ok: false, code: external(patched.code) };
          // The change is taken as made only when the provider says so: the
          // webhook is read again and must now state all of it.
          current = await read(owned.webhook_id, recorded);
          if (!current.ok) return { ok: false, code: external(current.code) };
          if (!confirmed(current.detail))
            return { ok: false, code: "invalid_response" };
        }
        return usable(owned.webhook_id, current.detail, "reused");
      }

      const created = await call(apiKey, "POST", "/v0/webhooks", {
        signal,
        body: {
          url: target.href,
          event_types: wanted,
          client_id: clientId,
        },
      });
      // A lost answer may have created it: the next call finds it by
      // `clientId` above and adopts it.
      if (!created.ok) return { ok: false, code: external(created.code) };
      const made = WebhookDetail.safeParse(created.body);
      if (!made.success) return { ok: false, code: "invalid_response" };
      // What was created must be what was asked for: this address, these
      // events, enabled, this workspace's name and nothing narrower. An
      // answer that leaves any of that unsaid is checked by reading the
      // webhook back.
      let detail = settled(created.body, made.data.webhook_id, true);
      if (!detail.ok)
        return {
          ok: false,
          code:
            detail.code === "webhook_conflict"
              ? "invalid_response"
              : external(detail.code),
        };
      if (
        !confirmed(detail.detail) ||
        !EmailWebhookSigningSecret.safeParse(detail.detail.secret).success
      ) {
        if (
          detail.detail.enabled === false ||
          (detail.detail.event_types != null &&
            !exactly(detail.detail.event_types))
        )
          return { ok: false, code: "invalid_response" };
        detail = await read(made.data.webhook_id, true);
        if (!detail.ok) return { ok: false, code: external(detail.code) };
        if (!confirmed(detail.detail))
          return { ok: false, code: "invalid_response" };
      }
      return usable(made.data.webhook_id, detail.detail, "created");
    },

    async removeWebhook({ credentials, webhookId, clientId, signal }) {
      const apiKey = keyOf(credentials);
      const id = segment(webhookId);
      if (!apiKey || !id) return { ok: false, code: "invalid_request" };
      const read = await call(apiKey, "GET", `/v0/webhooks/${id}`, { signal });
      if (!read.ok)
        return read.code === "not_found"
          ? { ok: true }
          : { ok: false, code: external(read.code) };
      const detail = WebhookDetail.safeParse(read.body);
      if (!detail.success) return { ok: false, code: "invalid_response" };
      // Renamed since this workspace made it: no longer ours to delete.
      if (detail.data.client_id && detail.data.client_id !== clientId)
        return { ok: false, code: "webhook_conflict" };
      const answer = await call(apiKey, "DELETE", `/v0/webhooks/${id}`, {
        signal,
      });
      if (answer.ok || answer.code === "not_found") return { ok: true };
      return { ok: false, code: external(answer.code) };
    },
  };
}
