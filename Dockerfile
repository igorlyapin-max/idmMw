FROM node:22-bookworm AS node-build-base
COPY certs/customer-ca /usr/local/share/idmmw/customer-ca
COPY scripts/check-customer-ca.cjs /usr/local/share/idmmw/check-customer-ca.cjs
ARG CUSTOMER_CA_REQUIRED=false
RUN set -eu; \
  ca_dir=/usr/local/share/idmmw/customer-ca; \
  ca_bundle=/usr/local/share/ca-certificates/idmmw/customer-ca.crt; \
  system_bundle=/etc/ssl/certs/ca-certificates.crt; \
  mkdir -p "$(dirname "$ca_bundle")" /etc/ssl/certs; \
  node /usr/local/share/idmmw/check-customer-ca.cjs "$ca_dir" > "$ca_bundle"; \
  if [ -s "$ca_bundle" ]; then \
    if command -v update-ca-certificates >/dev/null 2>&1; then update-ca-certificates; fi; \
    if [ -f "$system_bundle" ]; then cat "$ca_bundle" >> "$system_bundle"; else cp "$ca_bundle" "$system_bundle"; fi; \
    if command -v npm >/dev/null 2>&1; then npm config set cafile "$system_bundle" --global; fi; \
  fi
ENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/idmmw/customer-ca.crt

FROM node-build-base AS dependency-base
ARG BUILD_DEPENDENCY_MODE=public
ARG BUILD_DOWNLOAD_RETRIES=3
ARG BUILD_DOWNLOAD_TIMEOUT_SECONDS=180
COPY scripts/build-dependencies.cjs /opt/

FROM dependency-base AS prisma-engines
WORKDIR /app
ARG PRISMA_ENGINES_MIRROR
ARG PRISMA_BUNDLE_SHA256
COPY scripts/prisma-engines.cjs /opt/
COPY package-lock.json ./
RUN --mount=type=secret,id=prisma_token \
    --mount=type=bind,source=build-inputs/prisma,target=/app/build-inputs/prisma \
    node /opt/prisma-engines.cjs

FROM scratch AS prisma-export
COPY --from=prisma-engines /opt/engines/ /

FROM dependency-base AS npm-base
ARG NPM_CONFIG_REGISTRY
ENV NPM_CONFIG_AUDIT=false NPM_CONFIG_FUND=false CHECKPOINT_DISABLE=1

FROM npm-base AS backend-build
WORKDIR /app
COPY --from=prisma-engines /root/.cache/prisma /root/.cache/prisma
COPY scripts/prisma-engines.cjs /opt/
COPY package.json package-lock.json ./
RUN --mount=type=secret,id=npmrc node /opt/build-dependencies.cjs
RUN --network=none node /opt/prisma-engines.cjs verify

ARG PRISMA_SCHEMA=prisma/schema.prisma
COPY prisma ./prisma
RUN --network=none case "${PRISMA_SCHEMA}" in \
    *sqlite*) DATABASE_URL="file:/tmp/idmmw-build.db" ./node_modules/.bin/prisma generate --schema="${PRISMA_SCHEMA}" ;; \
    *cockroach*) DATABASE_URL="postgresql://root@localhost:26257/defaultdb?sslmode=require" ./node_modules/.bin/prisma generate --schema="${PRISMA_SCHEMA}" ;; \
    *) DATABASE_URL="postgresql://idmmw:REPLACE_WITH_LOCAL_DB_CREDENTIAL@localhost:5432/idmmw" ./node_modules/.bin/prisma generate --schema="${PRISMA_SCHEMA}" ;; \
  esac

COPY nest-cli.json tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN set -eu; \
  for file in secrets.module.ts secret-resolver.service.ts indeed-pam-aapm.client.ts; do \
    test -s "src/secrets/$file" || { echo "Missing src/secrets/$file in backend build context; check .dockerignore and the Git checkout" >&2; exit 1; }; \
  done
RUN npm run build
RUN --network=none npm prune --offline --omit=dev && node /opt/prisma-engines.cjs generated

FROM npm-base AS admin-ui-build
WORKDIR /app/ui
COPY ui/package.json ui/package-lock.json ./
RUN --mount=type=secret,id=npmrc node /opt/build-dependencies.cjs
COPY VERSION /app/VERSION
COPY scripts/check-vite-build-prereqs.mjs /app/scripts/check-vite-build-prereqs.mjs
COPY ui/vite.config.ts ./
RUN node /app/scripts/check-vite-build-prereqs.mjs /app/ui admin-ui
COPY ui ./
RUN npm run build

FROM npm-base AS idm-emulator-build
WORKDIR /app/idm-emulator
COPY idm-emulator/package.json idm-emulator/package-lock.json ./
RUN --mount=type=secret,id=npmrc node /opt/build-dependencies.cjs
COPY scripts/check-vite-build-prereqs.mjs /app/scripts/check-vite-build-prereqs.mjs
COPY idm-emulator/vite.config.ts ./
RUN node /app/scripts/check-vite-build-prereqs.mjs /app/idm-emulator idm-emulator
COPY idm-emulator ./
RUN npm run build

FROM node:22-bookworm-slim AS runtime
COPY --from=node-build-base /usr/local/share/ca-certificates/idmmw/customer-ca.crt /usr/local/share/ca-certificates/idmmw/customer-ca.crt
# Bookworm slim has no public trust bundle until apt installs ca-certificates.
COPY --from=node-build-base /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY apt/debian.sources /etc/apt/sources.list.d/debian.sources
ENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/idmmw/customer-ca.crt

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3010

RUN groupadd --system idmmw \
  && useradd --system --gid idmmw --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin idmmw

ARG BUILD_DEPENDENCY_MODE=public
ARG BUILD_DOWNLOAD_RETRIES=3
ARG BUILD_DOWNLOAD_TIMEOUT_SECONDS=180
ARG DEBIAN_MIRROR
ARG DEBIAN_SECURITY_MIRROR
RUN --mount=type=bind,source=scripts/build-dependencies.cjs,target=/tmp/build-dependencies.cjs \
    --mount=type=secret,id=apt_auth,target=/etc/apt/auth.conf.d/customer.conf \
  node /tmp/build-dependencies.cjs apt \
  && opts="-o Acquire::Retries=$BUILD_DOWNLOAD_RETRIES -o Acquire::http::Timeout=$BUILD_DOWNLOAD_TIMEOUT_SECONDS -o Acquire::https::Timeout=$BUILD_DOWNLOAD_TIMEOUT_SECONDS" \
  && if [ "$BUILD_DEPENDENCY_MODE" = corporate ]; then opts="$opts -o Acquire::https::AllowRedirect=false"; fi \
  && apt-get $opts update --error-on=any \
  && apt-get $opts install -y --no-install-recommends ca-certificates openssl \
  && if [ -s "$NODE_EXTRA_CA_CERTS" ]; then update-ca-certificates && cat "$NODE_EXTRA_CA_CERTS" >> /etc/ssl/certs/ca-certificates.crt && npm config set cafile /etc/ssl/certs/ca-certificates.crt --global; fi \
  && rm -rf /var/lib/apt/lists/*

# Set ownership during copy. A later recursive chown duplicates node_modules in the image.
COPY --from=backend-build --chown=idmmw:idmmw /app/package.json /app/package-lock.json ./
COPY --from=backend-build --chown=idmmw:idmmw /app/node_modules ./node_modules
COPY --from=backend-build --chown=idmmw:idmmw /app/dist ./dist
COPY --from=backend-build --chown=idmmw:idmmw /app/prisma ./prisma
COPY --from=admin-ui-build --chown=idmmw:idmmw /app/ui/dist ./ui/dist
COPY --from=idm-emulator-build --chown=idmmw:idmmw /app/idm-emulator/dist ./idm-emulator/dist
COPY --chown=idmmw:idmmw VERSION ./VERSION

RUN --network=none CHECKPOINT_DISABLE=1 ./node_modules/.bin/prisma -v

RUN set -eu; \
  mkdir -p /app/build /app/data /app/logs; \
  actual_artifact_sha256="$(cd /app/ui/dist && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | awk '{print $1}')"; \
  printf '%s\n' "$actual_artifact_sha256" > /app/build/runtime-artifact.sha256; \
  chown idmmw:idmmw /app /app/ui /app/idm-emulator /app/data /app/logs /app/build /app/build/runtime-artifact.sha256

ARG APP_VERSION=0.0.0.0
ARG GIT_REVISION=unknown
ARG SOURCE_CLEAN=false
ARG BUILD_PROVENANCE=unverified-local
ARG RUNTIME_ARTIFACT_SHA256=unknown
ARG IMAGE_CREATED=unknown

RUN set -eu; \
  if [ "$APP_VERSION" != "0.0.0.0" ] && [ "$(cat /app/VERSION)" != "$APP_VERSION" ]; then \
    echo "APP_VERSION does not match /app/VERSION" >&2; \
    exit 1; \
  fi; \
  if [ "$RUNTIME_ARTIFACT_SHA256" != "unknown" ] && [ "$(cat /app/build/runtime-artifact.sha256)" != "$RUNTIME_ARTIFACT_SHA256" ]; then \
    echo "RUNTIME_ARTIFACT_SHA256 does not match /app/ui/dist" >&2; \
    exit 1; \
  fi

LABEL org.opencontainers.image.title="idmMw" \
  org.opencontainers.image.description="Avanpost IDM middleware" \
  org.opencontainers.image.version="${APP_VERSION}" \
  org.opencontainers.image.revision="${GIT_REVISION}" \
  org.opencontainers.image.created="${IMAGE_CREATED}" \
  ru.gkm.source.clean="${SOURCE_CLEAN}" \
  ru.gkm.build.provenance="${BUILD_PROVENANCE}" \
  ru.gkm.runtime-artifact.sha256="${RUNTIME_ARTIFACT_SHA256}"

ENV APP_VERSION=${APP_VERSION}
ENV GIT_REVISION=${GIT_REVISION}
ENV SOURCE_CLEAN=${SOURCE_CLEAN}
ENV BUILD_PROVENANCE=${BUILD_PROVENANCE}
ENV RUNTIME_ARTIFACT_SHA256=${RUNTIME_ARTIFACT_SHA256}
ENV IMAGE_CREATED=${IMAGE_CREATED}

USER idmmw

EXPOSE 3010

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "const http=require('http');const https=require('https');const tls=process.env.HTTP_TLS_ENABLED==='true';const req=(tls?https:http).request({host:'127.0.0.1',port:process.env.PORT||3010,path:'/health',rejectUnauthorized:false},(res)=>process.exit(res.statusCode>=200&&res.statusCode<400?0:1));req.on('error',()=>process.exit(1));req.end();"

CMD ["node", "dist/main.js"]
