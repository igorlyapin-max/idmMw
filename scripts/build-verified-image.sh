#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
source scripts/build-dependency-args.sh

PROFILE="dev-sqlite"
IMAGE=""
PRISMA_SCHEMA=""
PUSH_IMAGE="false"
CHECK_RUNTIME=""
DOCKER_PROGRESS="${DOCKER_PROGRESS:-plain}"
KEEP_ARTIFACT_IMAGE="${KEEP_ARTIFACT_IMAGE:-false}"
CUSTOMER_CA_REQUIRED="${CUSTOMER_CA_REQUIRED:-false}"

usage() {
  cat >&2 <<'USAGE'
Usage: scripts/build-verified-image.sh [options]

Options:
  --profile dev-sqlite|dev-postgres|ha-yugabyte|ha-cockroach|sqlite-test
  --image [REGISTRY[:PORT]/]REPOSITORY:TAG
  --prisma-schema PATH
  --push
  --no-runtime

Environment:
  BUILD_DEPENDENCY_MODE=public|corporate|local-engines
  NPM_CONFIG_REGISTRY, PRISMA_ENGINES_MIRROR, DEBIAN_MIRROR, DEBIAN_SECURITY_MIRROR
  PRISMA_BUNDLE_SHA256 (local-engines), NPMRC_FILE, PRISMA_TOKEN_FILE, APT_AUTH_FILE
  BUILD_DOWNLOAD_RETRIES=3 BUILD_DOWNLOAD_TIMEOUT_SECONDS=180
  BUILD_COLD_CACHE=true     Disable the first Docker build cache for CI checks
  CUSTOMER_CA_REQUIRED=true  Fail Docker build when certs/customer-ca has no *.crt or *.pem
USAGE
}

log() {
  printf '[%s] %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*" >&2
}

validate_image() {
  local LC_ALL=C
  local label='[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?'
  local registry="($label(\\.$label)*|\\[[a-fA-F0-9:]+\\])(:[0-9]+)?"
  local component='[a-z0-9]+(([._]|__|-+)[a-z0-9]+)*'
  local tag='[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}'
  local pattern="^($registry/)?$component(/$component)*:$tag$"
  local name="${1%:*}"
  if [[ ! "$1" =~ $pattern || ${#name} -gt 255 ]]; then
    echo "Invalid --image: expected [registry[:port]/]repository:tag, e.g. localhost:5000/idmmw:dev-sqlite-00.00.00.21" >&2
    exit 2
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --profile)
      PROFILE="${2:-}"
      shift 2
      ;;
    --image)
      validate_image "${2:-}"
      IMAGE="${2:-}"
      shift 2
      ;;
    --prisma-schema)
      PRISMA_SCHEMA="${2:-}"
      shift 2
      ;;
    --push)
      PUSH_IMAGE="true"
      shift
      ;;
    --no-runtime)
      CHECK_RUNTIME="false"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage
      exit 2
      ;;
  esac
done

case "$PROFILE" in
  dev-sqlite)
    DEFAULT_SCHEMA="prisma/schema.sqlite.prisma"
    DEFAULT_IMAGE="idmmw:dev-sqlite"
    DEFAULT_RUNTIME_CHECK="true"
    ;;
  dev-postgres)
    DEFAULT_SCHEMA="prisma/schema.prisma"
    DEFAULT_IMAGE="idmmw:dev-postgres"
    DEFAULT_RUNTIME_CHECK="false"
    ;;
  ha-yugabyte)
    DEFAULT_SCHEMA="prisma/schema.prisma"
    DEFAULT_IMAGE="idmmw:ha-yugabyte"
    DEFAULT_RUNTIME_CHECK="false"
    ;;
  ha-cockroach)
    DEFAULT_SCHEMA="prisma/schema.cockroach.prisma"
    DEFAULT_IMAGE="idmmw:ha-cockroach"
    DEFAULT_RUNTIME_CHECK="false"
    ;;
  sqlite-test)
    DEFAULT_SCHEMA="prisma/schema.sqlite.prisma"
    DEFAULT_IMAGE="idmmw:sqlite-test"
    DEFAULT_RUNTIME_CHECK="true"
    ;;
  *)
    usage
    exit 2
    ;;
esac

PRISMA_SCHEMA="${PRISMA_SCHEMA:-$DEFAULT_SCHEMA}"
IMAGE="${IMAGE:-$DEFAULT_IMAGE}"
CHECK_RUNTIME="${CHECK_RUNTIME:-$DEFAULT_RUNTIME_CHECK}"
VERSION="$(tr -d '[:space:]' < VERSION)"
REVISION="$(git rev-parse HEAD)"
CREATED="$(date -u +'%Y-%m-%dT%H:%M:%SZ')"
ARTIFACT_IMAGE="idmmw-artifact:${VERSION//./-}-${REVISION:0:12}-$$"

cleanup() {
  if [ "$KEEP_ARTIFACT_IMAGE" != "true" ]; then
    docker image rm "$ARTIFACT_IMAGE" >/dev/null 2>&1 || true
  fi
}

build_image() {
  local target_image="$1"
  local provenance="$2"
  local artifact_sha256="$3"
  local cache_args=()
  if [[ "${BUILD_COLD_CACHE:-false}" == true && "$provenance" == unverified-local ]]; then
    cache_args+=(--no-cache)
  fi

  log "docker build start image=${target_image} profile=${PROFILE} schema=${PRISMA_SCHEMA} provenance=${provenance}"
  docker build \
    --progress "$DOCKER_PROGRESS" \
    "${cache_args[@]}" \
    --build-arg PRISMA_SCHEMA="$PRISMA_SCHEMA" \
    "${DEPENDENCY_ARGS[@]}" \
    --build-arg APP_VERSION="$VERSION" \
    --build-arg GIT_REVISION="$REVISION" \
    --build-arg SOURCE_CLEAN=true \
    --build-arg BUILD_PROVENANCE="$provenance" \
    --build-arg RUNTIME_ARTIFACT_SHA256="$artifact_sha256" \
    --build-arg IMAGE_CREATED="$CREATED" \
    -t "$target_image" .
}

extract_artifact_sha256() {
  local image="$1"
  local artifact_sha256

  log "extract runtime artifact digest from image=${image}"
  artifact_sha256="$(docker run --rm --entrypoint cat "$image" /app/build/runtime-artifact.sha256 | tr -d '[:space:]')"
  if [[ ! "$artifact_sha256" =~ ^[0-9a-f]{64}$ ]]; then
    echo "Invalid runtime artifact digest extracted from ${image}: ${artifact_sha256}" >&2
    exit 1
  fi
  printf '%s\n' "$artifact_sha256"
}

if [[ ! "$VERSION" =~ ^[0-9]{2}\.[0-9]{2}\.[0-9]{2}\.[0-9]{2}$ ]] || [ "$VERSION" = "00.00.00.00" ]; then
  echo "Invalid release VERSION: $VERSION" >&2
  exit 1
fi

case "$CUSTOMER_CA_REQUIRED" in
  true|false)
    ;;
  *)
    echo "CUSTOMER_CA_REQUIRED must be true or false" >&2
    exit 2
    ;;
esac

log "preflight start image=${IMAGE} version=${VERSION} revision=${REVISION} runtime-check=${CHECK_RUNTIME} customer-ca-required=${CUSTOMER_CA_REQUIRED}"

if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "Tracked source is dirty; commit or reset tracked changes before verified image build" >&2
  exit 1
fi

case "$(git status --porcelain --untracked-files=all)" in
  ""|"?? AGENTS.md")
    ;;
  *)
    echo "Unexpected untracked files are present; verified image build allows only local AGENTS.md" >&2
    git status --short
    exit 1
    ;;
esac

dependency_args image
log "preflight passed dependency-mode=$BUILD_DEPENDENCY_MODE"
trap cleanup EXIT INT TERM
build_image "$ARTIFACT_IMAGE" "unverified-local" "unknown"
ARTIFACT_SHA256="$(extract_artifact_sha256 "$ARTIFACT_IMAGE")"
log "runtime artifact digest=${ARTIFACT_SHA256}"

build_image "$IMAGE" "verified" "$ARTIFACT_SHA256"

VERIFY_ARGS=(
  --image "$IMAGE"
  --version "$VERSION"
  --revision "$REVISION"
  --source-clean true
  --provenance verified
  --runtime-artifact-sha256 "$ARTIFACT_SHA256"
)
if [ "$CHECK_RUNTIME" != "true" ]; then
  VERIFY_ARGS+=(--no-runtime)
fi

log "verify image provenance start image=${IMAGE}"
scripts/verify-image-provenance.sh "${VERIFY_ARGS[@]}"

if [ "$PUSH_IMAGE" = "true" ]; then
  log "docker push start image=${IMAGE}"
  docker push "$IMAGE"
fi

log "verified image build completed image=${IMAGE}"
