#!/usr/bin/env bash
# Direct GitLab Node jobs use the same download and integrity policies as Docker.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
node scripts/check-customer-ca.cjs certs/customer-ca > "$tmp/ca.pem"
if [[ -s "$tmp/ca.pem" ]]; then
  export NODE_EXTRA_CA_CERTS="$tmp/ca.pem"
  cat /etc/ssl/certs/ca-certificates.crt "$tmp/ca.pem" > "$tmp/system.pem"
  export CURL_CA_BUNDLE="$tmp/system.pem" NPM_CONFIG_CAFILE="$tmp/system.pem"
fi
case "${1:-backend}" in
  backend)
    node scripts/prisma-engines.cjs "$tmp/engines"
    node scripts/build-dependencies.cjs
    node scripts/prisma-engines.cjs verify
    ;;
  ui|idm-emulator)
    cd "$1"
    node ../scripts/build-dependencies.cjs
    ;;
  *) exit 2 ;;
esac
