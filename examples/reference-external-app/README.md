# Reference External App (`app.json`)

A minimal, zero-dependency Node.js external application proving the OwnEverything v0.5 External App Protocol:

- `GET /app.json` — serves the standard `ExternalAppManifest` for 1-click discovery in `/catalog`
- `GET /health` — health endpoint checked outside database transactions
- `POST /webhook` — verifies `X-OwnEverything-Timestamp` (replay window) and `X-OwnEverything-Signature: sha256=<hex>` using `crypto.timingSafeEqual`, then calls back into `POST /api/mcp` with the short-lived `oe_run_` token (`tools/list` + `tools/call`)

## Run locally

1. Start OwnEverything (`pnpm dev` or `pnpm start`).
2. Start this external app:
   ```sh
   PORT=4100 pnpm --filter @example/reference-external-app start
   ```
3. In OwnEverything `/catalog`, click **Install external app**, enter `http://127.0.0.1:4100/app.json`, click **Fetch manifest**, review the **Requested workspace actions**, and click **Install**.
4. Copy the one-time webhook secret shown after install and restart the reference app with `WEBHOOK_SECRET=<copied-secret>`:
   ```sh
   PORT=4100 WEBHOOK_SECRET=whsec_... pnpm --filter @example/reference-external-app start
   ```
5. Create a task or memory entry in OwnEverything — the worker delivers a signed webhook to `http://127.0.0.1:4100/webhook`, and the reference app calls back into `/api/mcp` (`memory.entry.search` / `memory.entry.create`).

## Run unit tests

```sh
pnpm --filter @example/reference-external-app test
```
