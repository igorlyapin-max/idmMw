#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Stop at the next preflight check even if a bad image reference slips through.
check_reference() {
  local output status=0
  output="$(CUSTOMER_CA_REQUIRED=invalid bash scripts/build-verified-image.sh --image "$1" 2>&1)" || status=$?
  if [[ "$status" != 2 || "$output" != *"$2"* ]]; then
    echo "Unexpected image validation result for $1: $output" >&2
    exit 1
  fi
}
for image in idmmw:dev-sqlite localhost:5000/idmmw:dev-sqlite-00.00.00.21 registry.example/team_1/mw:RC.1; do
  check_reference "$image" 'CUSTOMER_CA_REQUIRED must be true or false'
done
for image in '' 'localhost:5000/idmmw:dev-sqlite:00.00.00.20' 'idmmw:' 'idmmw:bad tag' 'https://registry/idmmw:dev'; do
  check_reference "$image" 'Invalid --image'
done

check_dependency_error() {
  local expected="$1" output
  shift
  if output="$(env -i PATH="$PATH" "$@" bash -ec 'source scripts/build-dependency-args.sh; dependency_args image' 2>&1)" ||
    [[ "$output" != *"$expected"* || "$output" == *dummy-password* ]]; then
    echo "Unexpected dependency validation result for $expected" >&2
    exit 1
  fi
}
check_dependency_error BUILD_DEPENDENCY_MODE BUILD_DEPENDENCY_MODE=invalid
check_dependency_error PRISMA_BUNDLE_SHA256 BUILD_DEPENDENCY_MODE=local-engines
check_dependency_error PRISMA_ENGINES_MIRROR BUILD_DEPENDENCY_MODE=corporate
check_dependency_error NPM_CONFIG_REGISTRY BUILD_DEPENDENCY_MODE=corporate PRISMA_ENGINES_MIRROR=https://mirror.example/
check_dependency_error NPM_CONFIG_REGISTRY NPM_CONFIG_REGISTRY=https://user:dummy-password@mirror.example

# Export only synthetic files. Never copy the checkout or customer inputs into this probe.
tmp="$(mktemp -d "$PWD/context-probe.XXXXXXXX")"
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp/input"
cp .dockerignore "$tmp/input/"
sources=(src/secrets/indeed-pam-aapm.client.ts src/secrets/secret-resolver.service.ts src/secrets/secrets.module.ts src/secrets/future.ts)
private=(secrets/key.ts deploy/secrets/value src/secrets/local.json src/secrets/nested/key.ts src/secrets/.env.ts .env ui/.env.local certs/customer-ca/private.key .npmrc ui/.npmrc build-inputs/prisma/private.key)
portable=(build-inputs/prisma/manifest.json build-inputs/prisma/{libquery_engine.so.node,schema-engine}{.gz,.sha256,.gz.sha256})
for path in "${sources[@]}" "${private[@]}" "${portable[@]}" certs/customer-ca/test.crt certs/customer-ca/test.pem; do
  mkdir -p "$tmp/input/$(dirname "$path")"
  touch "$tmp/input/$path"
done
DOCKER_BUILDKIT=1 docker build --output "type=tar,dest=$tmp/export.tar" -f - "$tmp/input" <<'DOCKER'
FROM scratch
COPY . /
DOCKER
manifest="$(tar -tf "$tmp/export.tar")"
for path in "${sources[@]}" "${portable[@]}" certs/customer-ca/test.crt certs/customer-ca/test.pem; do
  grep -Fqx "$path" <<<"$manifest" || { echo "Missing in Docker context: $path" >&2; exit 1; }
done
for path in "${sources[@]}"; do
  if git check-ignore --no-index -q "$path"; then
    echo "Git excludes source: $path" >&2
    exit 1
  fi
done
for path in "${private[@]}"; do
  if grep -Fqx "$path" <<<"$manifest"; then
    echo "Unexpected Docker input: $path" >&2
    exit 1
  fi
  git check-ignore --no-index -q "$path" || { echo "Unexpected Git input: $path" >&2; exit 1; }
done
for path in "${portable[@]}"; do
  git check-ignore --no-index -q "$path" || { echo "Unexpected Git input: $path" >&2; exit 1; }
done
echo "Docker context, Git exclusions and image references passed"

# Exercise the actual build stage without network-dependent package installs.
mkdir -p "$tmp/ca/certs/customer-ca" "$tmp/ca/scripts"
cp Dockerfile .dockerignore "$tmp/ca/"
cp scripts/check-customer-ca.cjs "$tmp/ca/scripts/"
cp certs/customer-ca/README.md "$tmp/ca/certs/customer-ca/"
expect_ca_error() {
  if docker build --progress=plain --target node-build-base --build-arg CUSTOMER_CA_REQUIRED=true "$tmp/ca" >"$tmp/build.log" 2>&1; then
    echo "Expected Docker to reject invalid CA input" >&2
    exit 1
  fi
  grep -Fq "Error: $1" "$tmp/build.log" || { cat "$tmp/build.log" >&2; exit 1; }
}
expect_ca_error "CUSTOMER_CA_REQUIRED=true but no"
touch "$tmp/ca/certs/customer-ca/placeholder.crt"
expect_ca_error "Expected public PEM certificates only"
echo "Required CA checks passed"
