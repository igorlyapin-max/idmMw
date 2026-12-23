# Container deployment admin guide

This guide is the handoff document for unix administrators who deploy idmMw as
containers with prebuilt images, `.env` files and secrets resolved through PAM.

## Delivery artifacts

| Scenario             | Compose file                             | Env template                                    | Image tag                             |
| -------------------- | ---------------------------------------- | ----------------------------------------------- | ------------------------------------- |
| Default DEV, SQLite  | `deploy/docker-compose.dev-sqlite.yml`   | `deploy/profiles/dev-sqlite.env.example`        | `REPLACE_REGISTRY/idmmw:dev-sqlite`   |
| DEV APP + PostgreSQL | `deploy/docker-compose.dev-postgres.yml` | `deploy/profiles/dev-postgres.env.example`      | `REPLACE_REGISTRY/idmmw:dev-postgres` |
| HA, YugabyteDB YSQL  | `deploy/docker-compose.prod-ha.yml`      | `deploy/profiles/prod-ha-yugabyte.env.example`  | `REPLACE_REGISTRY/idmmw:ha-yugabyte`  |
| HA, CockroachDB      | `deploy/docker-compose.prod-ha.yml`      | `deploy/profiles/prod-ha-cockroach.env.example` | `REPLACE_REGISTRY/idmmw:ha-cockroach` |

`deploy/docker-compose.sqlite-test.yml` and
`deploy/profiles/sqlite-test.env.example` remain CI/disposable smoke artifacts,
not the administrator-facing default.

## Build and push images

Build images once in CI or on a controlled build host, then push them to the
corporate registry. Runtime hosts should use `image:`, not `build:`.
Use the verified helper for delivery images. It embeds root `VERSION`, full Git
revision, clean-source state, OCI labels and the Admin UI runtime artifact
checksum, then verifies those values against the built image. A raw local
`docker build` is allowed only for development and is treated as
`unverified-local`.

If the build host reaches the corporate registry, package mirrors, npm proxy or
other build-time endpoints through a private CA, place the CA files under
`certs/customer-ca/` before running the helper. Accepted suffixes are `.crt` and
`.pem`. Use only public CA certificates in PEM format directly in this directory.
Docker validates the files and installs the same bundle in both stages after
their external base `FROM`, before `npm ci` or `apt-get update`. Empty, malformed
or non-CA inputs are rejected. Real CA files are
ignored by Git but are included in the Docker build context.

The runtime image also copies `apt/debian.sources` to
`/etc/apt/sources.list.d/debian.sources` before the first `apt-get update`. The
committed file uses standard Debian Bookworm repositories. Set both
`DEBIAN_MIRROR` and `DEBIAN_SECURITY_MIRROR` for internal repositories without
editing tracked files. Keep APT credentials out of the sources file. See
[Сборка в закрытом контуре](#сборка-в-закрытом-контуре) for the complete build contract.

For `apt-get update` timeouts, check access to both the Debian and Debian
security repositories from the build network. The slim stage receives the
public and customer CA bundle before apt runs, so a signed HTTPS mirror can
be used without disabling TLS or repository signature checks.

Set `CUSTOMER_CA_REQUIRED=true` when the release build must fail closed if no
customer CA is present:

```bash
CUSTOMER_CA_REQUIRED=true bash scripts/build-verified-image.sh \
  --profile dev-sqlite \
  --image "localhost:5000/idmmw:dev-sqlite-$(cat VERSION)" \
  --push
```

Replace `localhost:5000` with the approved registry. Use a single tag after
the repository: `idmmw:dev-sqlite-00.00.00.21`, not `idmmw:dev-sqlite:00.00.00.21`.
The colon in the registry port is independent. Set `IDMMW_IMAGE` to the same
full reference in the deployment env. Omit `--push` for local verification.

If the backend reports missing `src/secrets/*.ts` imports, verify that the
checkout includes the NestJS modules and the matching `.dockerignore`. Only
direct TypeScript files in that directory are application source. Do not copy
credentials there. Run `bash scripts/test-docker-context.sh` to check Git and
BuildKit filtering using synthetic files. After changing ignore rules, build a
clean revision with the verified helper; a host TypeScript build cannot prove
that Docker received all required files.

The verified helper is Docker-first. It does not build `ui/dist` on the host and
does not use host `npm` output as release evidence. The helper builds a
temporary Docker image, extracts `/app/build/runtime-artifact.sha256` from that
image, then builds the final `verified` image and checks the same digest through
image labels, embedded files, `/health` and `/about`. The SQLite smoke also
checks `/ready`, `/metrics` and the served Admin UI inside the running container.
Build logs contain
timestamped phase markers for preflight, Docker build, digest extraction,
runtime smoke and push; use those markers to identify slow registry, mirror or
dependency phases.

The Admin UI and IDM emulator use Vite with `build.cssMinify=esbuild` so CSS
minification does not require the optional native `lightningcss-*` package.
The Docker build still runs a Vite preflight after `npm ci`; if the corporate
npm mirror or proxy omits required native build packages such as
`@rolldown/binding-linux-x64-gnu`, the preflight fails before `npm run build`
with a direct dependency diagnostic.

If a build fails with
`Cannot find module '../lightningcss.linux-x64-gnu.node'`, verify that the
checkout contains the Vite config change above. On older revisions without that
change, the customer npm mirror must serve `lightningcss-linux-x64-gnu` as an
optional dependency for Debian/glibc x64 builds.

```bash
bash scripts/build-verified-image.sh \
  --profile dev-sqlite \
  --image REPLACE_REGISTRY/idmmw:dev-sqlite \
  --push

bash scripts/build-verified-image.sh \
  --profile dev-postgres \
  --image REPLACE_REGISTRY/idmmw:dev-postgres \
  --no-runtime \
  --push

bash scripts/build-verified-image.sh \
  --profile ha-yugabyte \
  --image REPLACE_REGISTRY/idmmw:ha-yugabyte \
  --no-runtime \
  --push

bash scripts/build-verified-image.sh \
  --profile ha-cockroach \
  --image REPLACE_REGISTRY/idmmw:ha-cockroach \
  --no-runtime \
  --push
```

The Prisma schema is selected at image build time. Do not reuse a SQLite image
for PostgreSQL/Yugabyte/Cockroach runtime, and do not reuse a Cockroach image
for Yugabyte.

## Сборка в закрытом контуре

`BUILD_DEPENDENCY_MODE` задаётся **на узле сборки**, не в Compose работающего
сервиса. Доступны три режима для всех пяти профилей:

- `public` (по умолчанию): стандартные адреса из таблицы. Допускаются явные
  переопределения, например только `PRISMA_ENGINES_MIRROR`.
- `corporate`: обязательны четыре адреса HTTPS ниже. Нет автоматического
  перехода на публичные адреса. Для строгой изоляции задайте на runner/BuildKit
  разрешённые направления и запретите прямой внешний доступ, в том числе
  редиректы с npm-зеркала. Используйте репозитории, возвращающие сами файлы.
- `local-engines`: Prisma берётся только из проверенного локального комплекта.
  **Не полный offline**: npm, APT и базовые образы остаются необходимы.
  При отсутствии явных зеркал npm и APT используются публичные адреса.

| Потребитель | Стандартный адрес | Настройка и доверие |
| --- | --- | --- |
| Docker daemon / BuildKit | Docker Hub, TCP 443, `node:22-bookworm`, `node:22-bookworm-slim` | Заранее загрузить образы или настроить registry mirror и CA на daemon/builder. CA внутри Dockerfile для FROM ещё недоступен. |
| npm: backend, UI, IDM emulator | `registry.npmjs.org:443` | `NPM_CONFIG_REGISTRY`, включая путь репозитория. Node CA и системный пакет CA. Нужны tarball из всех трёх lock-файлов и нативные optional dependencies. |
| Prisma: curl до backend npm ci | `binaries.prisma.sh:443` | `PRISMA_ENGINES_MIRROR` или локальный комплект. Проверяется системный CA, загружаются бинарные архивы и SHA-256. |
| APT runtime | `deb.debian.org:80` из `apt/debian.sources` | `DEBIAN_MIRROR` и `DEBIAN_SECURITY_MIRROR`, HTTPS, системный CA, подписи Debian Bookworm. Не меняйте suites, components и Signed-By. |

На зеркалах по умолчанию TCP 443 или явный порт URL. Проверьте DNS и маршруты
**из сети сборщика**. При необходимости экспортируйте `HTTP_PROXY`, `HTTPS_PROXY`,
`NO_PROXY` (внутренние имена через запятую). Не помещайте логины, пароли, токены
или query-параметры в URL. Для закрытого контура с собственным CA положите
публичные PEM в `certs/customer-ca/` и задайте `CUSTOMER_CA_REQUIRED=true`.
Это проверка входных сертификатов, а не способ исправления любого ECONNRESET.

### Пример для Nexus или Artifactory

```bash
export BUILD_DEPENDENCY_MODE=corporate CUSTOMER_CA_REQUIRED=true
export NPM_CONFIG_REGISTRY=https://nexus.example/repository/npm/
export PRISMA_ENGINES_MIRROR=https://nexus.example/repository/prisma/
export DEBIAN_MIRROR=https://nexus.example/repository/debian
export DEBIAN_SECURITY_MIRROR=https://nexus.example/repository/debian-security
export BUILD_DOWNLOAD_RETRIES=3 BUILD_DOWNLOAD_TIMEOUT_SECONDS=180
# Только при необходимости аутентификации, файлы вне репозитория:
# export NPMRC_FILE=/run/ci/npmrc PRISMA_TOKEN_FILE=/run/ci/prisma_token APT_AUTH_FILE=/run/ci/apt_auth
bash scripts/build-verified-image.sh --profile dev-sqlite \
  --image localhost:5000/idmmw:dev-sqlite-$(cat VERSION)
```

Добавляйте `--push` только после настройки registry. Обёртка передаёт файлы
через BuildKit secrets: `npmrc` (только строки вида
`//nexus.example/repository/npm/:_authToken=REPLACE_TOKEN`),
`prisma_token` (только значение Bearer-токена, обязательно задать частное
`PRISMA_ENGINES_MIRROR`), `apt_auth` (формат
`apt_auth.conf`). Не передавайте секреты в build args или контексте.
При смене токена используйте `BUILD_COLD_CACHE=true`, чтобы проверить новые
права: смена содержимого BuildKit secret не сбрасывает кеш слоя.

Для Prisma нужен raw/generic proxy к `https://binaries.prisma.sh/`, не npm
proxy. Формат пути относительно корня зеркала:
`all_commits/<revision>/<target>/<file>`. Ревизию и версию сборка читает из
`package-lock.json` (пакеты `@prisma/engines-version`, `prisma`).
Цель Bookworm: `debian-openssl-3.0.x` (amd64) или
`linux-arm64-openssl-3.0.x` (arm64). Для каждого файла
`libquery_engine.so.node` и `schema-engine` требуются три объекта:
`<file>.gz`, `<file>.gz.sha256`, `<file>.sha256`. Не распаковывайте архивы
на прокси. Запросы GET должны отдавать полный объект с HTTP 200, без редиректа
на CDN или страницу входа. Достаточно доступа на чтение.

### Перенос без доступа к Prisma CDN

1. На доверенном узле с Docker BuildKit и той же целевой архитектурой из
   соответствующего checkout выполните команду ниже. На хосте нужны Bash,
   tar и sha256sum, Node и npm не требуются. Для экспорта через зеркало
   вместо public задайте corporate и адрес Prisma.
2. Перенесите каталог `build-inputs/prisma/` (шесть объектов плюс
   `manifest.json`) в тот же путь на сборщике. Передайте напечатанный
   `PRISMA_BUNDLE_SHA256` отдельно доверенным каналом, например защищённой
   переменной CI. Не вычисляйте ожидаемое значение из непроверенной копии.
3. На сборщике задайте зеркала npm и Debian, как в примере выше, и запустите
   вторую команду. Изменение версии, revision или архитектуры требует нового
   комплекта. Не коммитьте комплект и не копируйте его в runtime.

```bash
# Узел с доступом к источнику
BUILD_DEPENDENCY_MODE=public bash scripts/prepare-prisma-engines.sh

# Закрытый сборщик
export BUILD_DEPENDENCY_MODE=local-engines
export PRISMA_BUNDLE_SHA256=REPLACE_WITH_TRUSTED_64_HEX_DIGEST
bash scripts/build-verified-image.sh --profile dev-sqlite --image idmmw:dev-sqlite
```

### Локализация ошибки сборки

- `load metadata`: проверить registry, авторизацию и CA на Docker daemon.
- `Prisma GET`: смотреть имя, host, attempt, dnsSec, tlsReadySec (время от
  начала запроса до завершения TLS), bytes и elapsedMs. DNS, proxy DNS,
  timeout, connection reset, partial transfer, HTTP 408/429/5xx: проверить
  сеть, прокси, ограничение размера и времени полной загрузки. HEAD не
  подтверждает передачу архива. Повторы Prisma: 0..3 сверх первой попытки,
  задержки 1/2/4 секунды. Таймаут 1..1800 секунд на попытку. Для npm и APT
  заданы их собственные параметры повторов и таймаутов.
- TLS certificate: проверить цепочку/имя и CA сборщика. 401/403: доступ и
  scoped credentials. 404: корень зеркала, revision, target, наличие всех
  шести файлов. Эти ошибки Prisma не повторяются. SHA-256 mismatch: прекратить
  использование комплекта, проверить кеш прокси и заново получить артефакты.
- `npm ci stage=...`: проверить именно npm mirror, доступ к tarball и нативным
  пакетам. Нативные модули собираются с локальными заголовками Node. Не
  отключайте TLS, lifecycle scripts или проверки SHA-256.
- Проверка установленных движков, генерация клиента, prune и запуск Prisma CLI
  выполняются с `--network=none`. Проверка SQLite в образе выполняет
  `prisma db push --skip-generate` на новой временной базе, не на БД заказчика.

В GitLab те же переменные действуют в прямых Node jobs. Нужны Docker BuildKit,
образ Node Bookworm с curl/openssl и компилятором, доступные образы runner и
DinD и настроенный источник APK для docker:cli. Предоставьте CA и при
`local-engines` комплект **до** jobs (защищённые входы runner), секретные
файлы через file variables. Для `container:restricted` назначьте runner
с сетевым запретом публичных CDN. Тест зеркала без внешней сети:

```bash
docker run --rm --network none -v "$PWD:/src:ro" -w /src node:22-bookworm \
  node --test scripts/test-build-dependencies.cjs
bash scripts/test-docker-context.sh
```

## Default DEV deployment: SQLite

Use this profile as the default small DEV contour when no external database is
allocated. It stores the SQLite database in a Docker volume.

```bash
cp deploy/profiles/dev-sqlite.env.example deploy/profiles/dev-sqlite.env
```

Edit `deploy/profiles/dev-sqlite.env`:

- replace `REPLACE_REGISTRY` in `IDMMW_IMAGE`;
- keep `IDMMW_HOST_PORT=3010` unless the DEV host already uses the port;
- keep `PORT=3010` inside the container because the image healthcheck uses it;
- keep `DebugLogging__Enabled=false` by default.

Initialize the SQLite schema once:

```bash
docker compose \
  --env-file deploy/profiles/dev-sqlite.env \
  -f deploy/docker-compose.dev-sqlite.yml \
  --profile init run --rm idmmw-db-init
```

Start the application:

```bash
docker compose \
  --env-file deploy/profiles/dev-sqlite.env \
  -f deploy/docker-compose.dev-sqlite.yml \
  up -d idmmw
```

Check the runtime:

```bash
curl -fsS http://127.0.0.1:3010/health
curl -fsS http://127.0.0.1:3010/about
curl -fsS http://127.0.0.1:3010/metrics
```

## DEV deployment: APP + PostgreSQL

Use this profile when the DEV contour must mirror a PostgreSQL-compatible DB
topology while still running the database in compose.

```bash
cp deploy/profiles/dev-postgres.env.example deploy/profiles/dev-postgres.env
```

Edit `deploy/profiles/dev-postgres.env`:

- replace `REPLACE_REGISTRY` in `IDMMW_IMAGE`;
- keep local defaults `IDMMW_HOST_PORT=3010` and `POSTGRES_HOST_PORT=5433`
  unless the DEV host already uses these ports;
- for a real shared DEV host, replace `POSTGRES_PASSWORD` and the password part
  of `DATABASE_URL` with the same generated value.

Apply migrations:

```bash
docker compose \
  --env-file deploy/profiles/dev-postgres.env \
  -f deploy/docker-compose.dev-postgres.yml \
  --profile init run --rm idmmw-db-init
```

Start APP + DB:

```bash
docker compose \
  --env-file deploy/profiles/dev-postgres.env \
  -f deploy/docker-compose.dev-postgres.yml \
  up -d
```

Check:

```bash
curl -fsS http://127.0.0.1:3010/health
curl -fsS http://127.0.0.1:3010/about
curl -fsS http://127.0.0.1:3010/metrics
```

## HA deployment

HA profiles expect external YugabyteDB or CockroachDB, external Kafka, and a
reverse proxy or orchestrator in front of application workers. The compose file
uses `expose: 3010`; publish host ports in the platform layer when needed.

For YugabyteDB:

```bash
cp deploy/profiles/prod-ha-yugabyte.env.example deploy/profiles/prod-ha-yugabyte.env
```

For CockroachDB:

```bash
cp deploy/profiles/prod-ha-cockroach.env.example deploy/profiles/prod-ha-cockroach.env
```

In the copied file:

- replace `REPLACE_REGISTRY`, DB hostnames and every `REPLACE_WITH_*` value;
- use `secret://...` or `aapm://...` values for secrets managed by PAM;
- keep `ENCRYPTION_ENABLED=true` before storing connector secrets;
- keep `ADMIN_AUTH_ENABLED=true` for `/admin/*`;
- keep `DebugLogging__Enabled=false` by default.

Run migrations before normal startup:

```bash
docker compose \
  --env-file deploy/profiles/prod-ha-yugabyte.env \
  -f deploy/docker-compose.prod-ha.yml \
  --profile migrate run --rm idmmw-migrate
```

Start a worker:

```bash
docker compose \
  --env-file deploy/profiles/prod-ha-yugabyte.env \
  -f deploy/docker-compose.prod-ha.yml \
  up -d idmmw
```

For CockroachDB, use `deploy/profiles/prod-ha-cockroach.env`; the profile sets
`PRISMA_SCHEMA=prisma/schema.cockroach.prisma`.

## Secrets and PAM

Production and shared DEV contours should use PAM instead of plaintext secrets.
The app resolves secret references during startup when these variables are set:

```env
SECRETS_PROVIDER=IndeedPamAapm
SECRETS_INDEEDPAMAAPM_BASEURL=https://pam.company.local
SECRETS_INDEEDPAMAAPM_APPLICATIONTOKEN=<platform-injected-pam-token>
SECRETS_INDEEDPAMAAPM_TOKEN_TRANSPORT=header
SECRETS_INDEEDPAMAAPM_DEFAULTACCOUNTPATH=default/path
```

Examples of secret-backed runtime values:

```env
ADMIN_AUTH_LOCAL_PASSWORD=aapm://idmmw-admin-local-credential
ADMIN_AUTH_SESSION_SECRET=aapm://idmmw-admin-session-credential
ENCRYPTION_KEY_KEY_2026_06=aapm://idmmw-encryption-key-2026-06
```

`secret://...` and `aapm://...` must be the whole env value. Do not embed a
secret reference fragment inside `DATABASE_URL`. For the supplied `idmmw-migrate` one-shot service,
`DATABASE_URL` must already contain a resolved DSN because Prisma CLI does not
run the application PAM resolver. Let the platform inject the final DSN before
container startup, or render it from PAM outside the container. PAM bootstrap
credentials such as `SECRETS_INDEEDPAMAAPM_APPLICATIONTOKEN` must also be
injected by the platform and cannot be resolved through the same PAM resolver.

## Debug and logging contract

- `DebugLogging__Enabled=false` is the default for all administrator-facing
  profiles.
- `DebugLogging__Level=Basic` is safe for temporary routing diagnostics.
- `DebugLogging__Level=Verbose` is only for time-bound incident diagnostics;
  payloads are redacted through the structured logging pipeline.
- stdout/stderr are always active.
- `LOG_SINK=file` adds a second JSON sink at `LOG_FILE_PATH`; use it only when
  a collector, sidecar, syslog driver, ELK/OpenSearch route or equivalent
  platform log route picks up the file.
- Production HA examples use `LOG_SINK=file`, `/app/logs/idmmw.log` and the
  `logging` compose profile sidecar as the second operational delivery route.
- Admin UI provides a temporary runtime debug control on `Target Systems` rows.
  It creates an in-memory debug session for the selected `TargetSystem.name`
  with `Basic` or `Verbose` level and a bounded TTL. The setting is
  process-local, does not modify `.env`, and is lost on container restart.
  `Verbose` can be enabled for up to 4 hours for long customer-side incident
  reproduction; keep the default short duration for routine checks.
- The `Target Systems -> Logs` action shows the current process ring buffer for
  the selected target system. It is intended for incident triage and does not
  replace `docker compose logs`, `LOG_SINK=file`, a collector, syslog, Kafka log
  topic, ELK/OpenSearch route or another operational sink. The Admin API returns
  the safe log view (`id`, `time`, `level`, `msg`, `event`, `diagnostic`,
  `diagnosticLevel`, `targetSystem`, `context`, `method`, `path`, `status`,
  `responseTime`, `details`). For diagnostic events, `details` contains only
  allowlisted structured fields emitted by idmMw diagnostics, such as request
  shape, connector hints and target response summaries. Raw pino request
  records, headers, query strings, payloads, response bodies and configs are not
  exposed through this endpoint.
- `Verbose` debug from Admin UI follows the same redaction policy as
  `DebugLogging__Level=Verbose`: secrets, auth headers, cookies, passwords,
  tokens and private key material must not appear in UI log responses.

## Verified image identity

Before replacing a deployed image, record the configured image reference and
the currently running container image id:

```bash
docker compose --env-file deploy/profiles/dev-sqlite.env \
  -f deploy/docker-compose.dev-sqlite.yml images idmmw
docker inspect --format '{{.Image}}' <running-idmmw-container>
```

After pulling a replacement image, recreate the container. `docker compose
restart` keeps the old image id and is not a source freshness proof.

```bash
docker compose --env-file deploy/profiles/dev-sqlite.env \
  -f deploy/docker-compose.dev-sqlite.yml pull idmmw
docker compose --env-file deploy/profiles/dev-sqlite.env \
  -f deploy/docker-compose.dev-sqlite.yml up -d --force-recreate idmmw
```

Confirm that `/about` and `/health` expose the same build identity as the image
labels:

```bash
curl -fsS http://127.0.0.1:3010/about
docker image inspect REPLACE_REGISTRY/idmmw:dev-sqlite \
  --format '{{json .Config.Labels}}'
```

The fields `version`, `gitRevision`, `sourceClean`, `provenance` and
`runtimeArtifactSha256` must match the release commit and image labels.
`provenance=unverified-local`, version `0.0.0.0`, missing revision, or a
different running image id blocks customer handoff. `docker compose --no-cache`
does not rebuild image-only services and is not release evidence.

## Acceptance checklist

- `docker compose config` succeeds for the selected compose/env pair.
- DB init or migration one-shot completes successfully.
- App container starts without restart loops.
- `/health` returns public liveness success.
- `/about` and `/health` expose verified build identity for the running image.
- `/ready` returns dependency readiness for DB, Redis and Kafka on the internal
  route.
- `/metrics` exposes Prometheus metrics on the internal route, or requires
  integration HMAC when `METRICS_PUBLIC_ENABLED=false`.
- Running container image id matches the freshly pulled verified image id.
- Admin UI is reachable when `ADMIN_UI_ENABLED=true`.
- `/webhooks/avanpost` and `/idm/*` reject unsigned requests when
  `INTEGRATION_AUTH_ENABLED=true`.
- No real secrets are stored in committed env templates.

Focused local acceptance commands for diagnostics and Target Systems changes:

```bash
npm run test:runtime-smoke
npm run test:admin-ui-target-systems-smoke
POSTGRES_ROLE_TEST_IMAGE=postgres:17-alpine npm run test:postgres-role-live
```
