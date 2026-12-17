# `@owneverything/mod-capture`

Lead capture forms, anti-bombing double opt-in verification, first/last-touch UTM attribution, and durable idempotent CRM lead ingestion.

## Architecture

- Public routes (`/p/f/:slug`, `/p/f/:slug/confirm`) authenticate through restricted `service` principals with explicit `allowedActions` (`capture:ingest`, `capture:confirm`) and never expose human/agent permissions.
- Double opt-in confirmation emails route exclusively through `EmailDispatchPort` (`workspace.email-dispatch`) on the `transactional` mail lane. When Capture's `emailApiKey` secret (or Broadcasts' `emailApiKey` while Broadcasts is enabled) is configured, confirmation emails dispatch via Resend (`POST /emails`); otherwise they fall back to the workspace's default `EmailOutboundPort` transport and `OWNEVERYTHING_EMAIL_API_KEY`.
- Submissions and UTM attributions persist durably even when CRM is disabled (`skipped_crm_disabled`) and can be replayed via `capture.submission.retryCrmSync`.

## Trusted Proxy IP Rate Limiting

Per-IP rate limits (`submit:ip`, `submit:form:ip`, `confirm:ip`) are enabled only when a trusted proxy header is explicitly configured; otherwise requests fall back to the per-form `200/hour` burst cap so untrusted visitors do not collapse into a single shared bucket.

- `OWNEVERYTHING_TRUST_FLY_IP=1` — trust `Fly-Client-IP`.
- `OWNEVERYTHING_TRUST_REAL_IP=1` — trust `X-Real-IP`.
- `OWNEVERYTHING_TRUST_FORWARDED_FOR=1` — trust the rightmost valid IP in `X-Forwarded-For` appended by your reverse proxy.
