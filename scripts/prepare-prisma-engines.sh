#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/build-dependency-args.sh
dependency_args export

dest=build-inputs/prisma
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
docker build --progress "${DOCKER_PROGRESS:-plain}" --target prisma-export \
  "${DEPENDENCY_ARGS[@]}" --output type=tar,dest=- . | tar --no-same-owner -xf - -C "$tmp"
for file in {schema-engine,libquery_engine.so.node}{.gz,.sha256,.gz.sha256} manifest.json; do
  test -s "$tmp/$file"
  mv -f "$tmp/$file" "$dest/$file"
done
printf 'PRISMA_BUNDLE_SHA256=%s\n' "$(sha256sum "$dest/manifest.json" | cut -d' ' -f1)"
