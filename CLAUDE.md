# Working in this repo

Read `docs/adr/` before changing architecture. Every numbered ADR there is a
standing decision. If a change needs a different decision, write a new ADR that
supersedes the old one; do not edit old ADRs.

## Non-negotiable rules

- **Module isolation (ADR 0002).** Code under `modules/*` imports only from
  `@owneverything/core` and `@owneverything/contracts`. Never from another module. Core never
  imports from modules. `pnpm check:boundaries` enforces this and must pass.
- **Plugins first (ADR 0003).** When a customer wants different behaviour, the
  answer is a plugin using a documented extension point. Suggest a core change
  only when no extension point fits, and then add the extension point upstream
  rather than special-casing one customer.
- **Events go through the bus (ADR 0004).** Modules publish and subscribe via
  the `EventBus` interface in core. Do not import the Postgres implementation
  directly from a module.
- **Public-reader docs.** Everything in this repo will be open source. No
  customer names, pricing, or pilot details in code, docs, or commits.

## Commits and pull requests

- Conventional commits: `feat(crm): ...`, `fix(core): ...`, `docs(adr): ...`.
- Never add AI-provider attribution to PR titles, descriptions, or commit
  messages, including OpenAI, ChatGPT, Codex, Claude, or Anthropic. No AI
  `Co-Authored-By` trailers, "Generated with" footers, badges, or similar credits.
- Keep PRs scoped to one module or one ADR where possible.

## Commands

- `pnpm install` — install all workspaces
- `pnpm dev` — start the web shell at http://127.0.0.1:3000
- `pnpm build` / `pnpm start` — build and run the production Node app
- `pnpm typecheck` — TypeScript across the monorepo
- `pnpm check:boundaries` — module isolation rules
- `pnpm test` — unit tests; outbox integration tests run only when `DATABASE_URL` is set
- `pnpm test:e2e` — browser tests against a production build (run `pnpm build`
  first; install Chromium with `pnpm --filter @owneverything/web exec playwright install chromium`)
- Disposable Postgres for tests. Always pass a project name unique to this
  checkout (e.g. the worktree name) and a free port. Without `-p`, every checkout
  shares the default `deploy` project and recreates other checkouts' running
  databases:
  `OWNEVERYTHING_PG_PORT=<free port> docker compose -p owneverything-<checkout> -f deploy/docker-compose.yml up -d --wait postgres`,
  then `DATABASE_URL=postgres://owneverything:owneverything@localhost:<port>/owneverything_test pnpm test`.
  Remove it afterwards with `docker compose -p owneverything-<checkout> -f deploy/docker-compose.yml down -v`.
- `pnpm --filter @owneverything/core db:generate` — regenerate core migrations after a schema change

## Stack (decided, see ADRs 0005 and 0006)

- Web: TanStack Start, deployed as a plain Node process.
- Data: Drizzle with postgres.js. Use the core query builder, not the
  relational query API. Each package owns its `drizzle/` migrations folder.

## Web shell

- `apps/web/src/modules/enabled.ts` is the explicit composition root. Module
  pages live in `modules/*/src/web.tsx`; see `apps/web/README.md` to add one.
- Keep browser imports separate from server code. Use the `@owneverything/core/plugins`
  subpath for the registry and `@owneverything/core/web` for the web contract.
- Do not edit `apps/web/src/routeTree.gen.ts` by hand; Vite generates it.
- Keep the shell honest about unfinished capabilities: no pretend authentication or buttons that imply unimplemented actions.
  Fictional fixtures are allowed in clearly labeled demo screens; state explicitly
  that edits are temporary and never represent them as saved customer data.

## Executable actions and customer overrides

- Built-in business behavior must use the same `ServerPlugin`/action contracts
  as customer plugins. Keep customer policy in explicit plugins, not forks.
- `apps/web/src/server/platform.ts` is the server composition example. Browser
  imports must never reach it. The workspace authentication adapter supplies browser action principals;
  unconfigured installations remain demo-only.
- Mutations require retry keys, expected versions for updates, and same-tx
  outbox publication. Never call external services inside transaction handlers.
- Plugins are trusted server code, not sandboxed. Self-hosted and managed builds
  use the same code and initial per-customer database topology (ADR 0007).
- Use a disposable database for tests; outbox tests clear the outbox.
