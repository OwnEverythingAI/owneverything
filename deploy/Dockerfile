# syntax=docker/dockerfile:1
#
# OwnEverything application image. Build from the repository root:
#
#   docker build -f deploy/Dockerfile -t owneverything:local .                    # runtime (default)
#   docker build -f deploy/Dockerfile --target tools -t owneverything:local-tools .
#
# Both targets come from the same commit, lockfile and build stage. `runtime`
# contains only Node and the bundled server output. `tools` keeps the workspace
# source and dependencies so operator commands (`pnpm auth migrate`, `pnpm crm`,
# `pnpm worker`) run unchanged; migrations are read from each package's
# `drizzle/` folder at run time. See deploy/README.md.

ARG NODE_IMAGE=node:22.23.4-bookworm-slim

FROM ${NODE_IMAGE} AS base
ENV PNPM_HOME=/pnpm \
    COREPACK_HOME=/opt/corepack \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    CI=1
ENV PATH="$PNPM_HOME:$PATH"
WORKDIR /app
# Install the exact pnpm version named by `packageManager` in package.json.
COPY package.json ./
RUN corepack enable \
 && corepack install \
 && chmod -R a+rX "$COREPACK_HOME"

FROM base AS build
# Fetch from the lockfile alone so the dependency layer survives source edits.
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm fetch --frozen-lockfile
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --offline
RUN pnpm build
RUN node apps/web/scripts/build-migrate.mjs

# Operator image: migrations, account administration, action CLI and worker.
FROM build AS tools
ENV NODE_ENV=production
USER node
ENTRYPOINT ["pnpm"]
CMD ["worker"]

# Web process: bundled Nitro server, boot migrations, and static assets only.
FROM ${NODE_IMAGE} AS runtime
# The web process needs no package managers at run time.
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-* \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    OWNEVERYTHING_MIGRATIONS_DIR=/app/migrations
WORKDIR /app
COPY --from=build --chown=root:root /app/apps/web/.output ./.output
COPY --from=build --chown=root:root /app/apps/web/.output-migrate/migrate.mjs ./migrate.mjs
COPY --from=build --chown=root:root /app/apps/web/.output-migrate/migrations ./migrations
COPY --from=build --chown=root:root /app/deploy/entrypoint.mjs ./entrypoint.mjs
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT || 3000}/api/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "entrypoint.mjs"]
