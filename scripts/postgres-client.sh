#!/bin/sh
# CI adapter: use clients from the same PostgreSQL image as the service.
# Symlink as psql, pg_dump and pg_restore in a directory on PATH.
set -eu
: "${GITHUB_WORKSPACE:?Run this adapter in GitHub Actions}"
set -- --network host --user "$(id -u):$(id -g)" \
  -e PGDATABASE -e PGHOST -e PGPORT -e PGUSER -e PGPASSWORD \
  -e PGSSLMODE -e PGSSLROOTCERT -e PGSSLCERT -e PGSSLKEY \
  -v "$GITHUB_WORKSPACE:$GITHUB_WORKSPACE" -w "$PWD" \
  postgres:17 "$(basename "$0")" "$@"
# Independent installation proofs export outside the checkout. Mount only the
# temporary directory selected by that runner, preserving paths with spaces.
if [ -n "${OWNEVERYTHING_PROOF_DIRECTORY:-}" ]; then
  set -- -v "$OWNEVERYTHING_PROOF_DIRECTORY:$OWNEVERYTHING_PROOF_DIRECTORY" "$@"
fi
exec docker run --rm "$@"
