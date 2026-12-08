# 0005. TanStack Start for the web application

- **Status:** Accepted
- **Date:** 2026-10-27

## Context

`apps/web` is the single deployable that composes core and the enabled
modules. It is a logged-in business application, so search indexing and
marketing-page rendering are irrelevant. It must ship as one self-hostable
container with no dependency on a particular cloud. Modules and plugins must be
able to contribute routes, server endpoints, and UI slots (ADR 0003). Most code
will be written by agents, so stable conventions matter more than novelty.

## Options considered

1. **Next.js.** The most deployed React framework and the one agents know
   best. File-system routing is resolved at build time, so plugin-contributed
   pages require code generation. Its caching, image, and incremental
   rendering features assume Vercel-like infrastructure and have changed
   repeatedly, which is a poor fit for self-hosting and for agents.
2. **TanStack Start.** Code-based or file-based routing with end-to-end type
   safety, typed server functions, and deployment to any Node host via Vite.
   Route trees are ordinary values, so a plugin can export routes and the app
   can compose them. Younger ecosystem; 1.0 is recent.
3. **React Router v7 (framework mode).** Mature Remix lineage, config-based
   routes, deploys anywhere. Slower feature pace; server data layer is less
   integrated than TanStack's server functions.
4. **Separate API server plus Vite SPA.** Maximum control, but we would
   maintain glue the frameworks already provide.

## Decision

TanStack Start. React Router v7 is the fallback if TanStack Start proves
unstable in practice; the two are close enough that the route-composition
model for plugins would survive a switch.

## Consequences

- Plugin routes and UI slots are composed at build time. A deploy is a build
  of the customer repository, which already contains the platform dependency
  and the customer's plugins. Runtime plugin loading is explicitly not
  promised.
- Pin framework versions and upgrade deliberately; the ecosystem is young.
- Server functions are the default way the UI talks to core. Modules do not
  expose their own HTTP APIs unless an integration requires it.
- The app must run as a plain Node process behind any reverse proxy. Features
  that require an edge runtime or a specific host are not used.
