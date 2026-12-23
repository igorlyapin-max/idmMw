# Sourced from the verified image builder and the portable Prisma exporter.
dependency_args() {
  local scope="$1" name value id
  BUILD_DEPENDENCY_MODE="${BUILD_DEPENDENCY_MODE:-public}"
  if [[ ! "${CUSTOMER_CA_REQUIRED:-false}" =~ ^(true|false)$ ]]; then
    echo 'CUSTOMER_CA_REQUIRED must be true or false' >&2
    return 2
  fi
  DEPENDENCY_ARGS=(--build-arg "BUILD_DEPENDENCY_MODE=$BUILD_DEPENDENCY_MODE"
    --build-arg "CUSTOMER_CA_REQUIRED=${CUSTOMER_CA_REQUIRED:-false}"
    --build-arg "BUILD_DOWNLOAD_RETRIES=${BUILD_DOWNLOAD_RETRIES:-3}"
    --build-arg "BUILD_DOWNLOAD_TIMEOUT_SECONDS=${BUILD_DOWNLOAD_TIMEOUT_SECONDS:-180}")
  case "$BUILD_DEPENDENCY_MODE" in
    public) ;;
    corporate)
      : "${PRISMA_ENGINES_MIRROR:?corporate requires PRISMA_ENGINES_MIRROR}"
      if [[ "$scope" == image ]]; then
        : "${NPM_CONFIG_REGISTRY:?corporate requires NPM_CONFIG_REGISTRY}"
        : "${DEBIAN_MIRROR:?corporate requires DEBIAN_MIRROR}"
        : "${DEBIAN_SECURITY_MIRROR:?corporate requires DEBIAN_SECURITY_MIRROR}"
      fi
      ;;
    local-engines)
      if [[ "$scope" != image || ! "${PRISMA_BUNDLE_SHA256:-}" =~ ^[a-f0-9]{64}$ ]]; then
        echo 'local-engines requires an existing bundle and PRISMA_BUNDLE_SHA256' >&2
        return 2
      fi
      DEPENDENCY_ARGS+=(--build-arg PRISMA_BUNDLE_SHA256)
      ;;
    *) echo 'Invalid BUILD_DEPENDENCY_MODE' >&2; return 2 ;;
  esac
  for name in NPM_CONFIG_REGISTRY PRISMA_ENGINES_MIRROR DEBIAN_MIRROR DEBIAN_SECURITY_MIRROR; do
    [[ "$scope" == image || "$name" == PRISMA_ENGINES_MIRROR ]] || continue
    [[ "$BUILD_DEPENDENCY_MODE" != local-engines || "$name" != PRISMA_ENGINES_MIRROR ]] || continue
    value="${!name:-}"
    [[ -n "$value" ]] || continue
    if [[ ! "$value" =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?(/[a-zA-Z0-9._~/-]*)?$ ]]; then
      echo "$name must be HTTPS without credentials or query parameters" >&2
      return 2
    fi
    DEPENDENCY_ARGS+=(--build-arg "$name")
  done
  for name in HTTP_PROXY HTTPS_PROXY NO_PROXY; do
    if [[ -n "${!name:-}" ]]; then DEPENDENCY_ARGS+=(--build-arg "$name"); fi
  done
  for name in NPMRC_FILE PRISMA_TOKEN_FILE APT_AUTH_FILE; do
    value="${!name:-}"
    [[ -n "$value" ]] || continue
    [[ "$scope" == image || "$name" == PRISMA_TOKEN_FILE ]] || continue
    [[ "$BUILD_DEPENDENCY_MODE" != local-engines || "$name" != PRISMA_TOKEN_FILE ]] || continue
    if [[ ! -s "$value" || "$value" == *,* ]]; then
      echo "$name must point to a non-empty BuildKit secret file" >&2
      return 2
    fi
    id="${name%_FILE}"
    DEPENDENCY_ARGS+=(--secret "id=${id,,},src=$value")
  done
}
