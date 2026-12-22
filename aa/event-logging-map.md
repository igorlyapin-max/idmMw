# Карта событий логирования

Structured logs отправляются через pino в stdout/stderr. `LOG_SINK=file`
добавляет второй JSON file sink. Diagnostic logging поддерживает `Basic` и
временный redacted `Verbose`.

| ID потока | Класс события | Источник | Когда фиксируется | Обязательные поля | Redaction / ограничения |
| --- | --- | --- | --- | --- | --- |
| IF-001 | `idm.webhook.received` | `WebhookController` / diagnostics | inbound webhook принят в обработку | `eventId`, `operation`, `targetSystem`, mode | без raw secrets; verbose payload только с redaction |
| IF-001, IF-008 | audit event | `AuditInterceptor` / core services | inbound и outbound processing | event id, operation, target system, status, error summary | persisted audit JSON может содержать business payload; в production включать encryption |
| IF-004, IF-005 | Kafka producer/consumer status | Kafka services | connect, consume, publish, failure | topic, partition при наличии, status/error summary | не логировать message payload secrets |
| IF-006 | connector operation result | connector/core services | success/failure/retry connector | connector, operation, target system, status | redact endpoint credentials, tokens, passwords, TLS material |
| IF-003 | admin auth/session event | auth/admin services | login, SSO login, logout, unauthorized request | user id/name если безопасно, result | без passwords или session cookie values |
| IF-003, IF-008 | TargetSystem CRUD | admin services | create/update/delete/test | target system id/name/type, result | никогда не логировать secret values из `TargetSystem.config` |
| IF-003, IF-008 | DLQ action | admin/DLQ services | retry, skip, retry-many, lease conflict | DLQ id, target system, status | replay payload по умолчанию не логировать |
| IF-009 | `startup.complete` | `main.ts` | process startup complete | URLs, TLS/debug/logging state | без secrets |
| IF-009 | shutdown signal | `main.ts` | SIGINT/SIGTERM | signal, service URLs | без secrets |
| IF-010 | metrics scrape | HTTP metrics middleware | request completion | method, normalized route, status, duration | без query values или bodies |
| IF-011 | secret provider operation | secret resolver | success/failure при secret resolution | provider, reference id/path если безопасно, status | никогда не логировать resolved secret value или token |
| IF-013 | `scim.completed`, `scim.request`, `scim.response` | SCIM | запрос | eventId, операция, метод, система, статус, длительность | без Authorization, фильтров и тел |
| IF-003 | `scim.config.conflict`, `scim.directory.changed`, `scim.reconciled` | SCIM | конфликт или сверка | ID системы, версия каталога или операция | без ключа |
| IF-013 | `scim.identity.conflict`, `scim.validation.failed`, `scim.directory.incomplete`, `scim.reconciliation.required`, `connector.groupMapping.failed` | SCIM | ошибка обработки | операция, статус | без значений атрибутов |
| IF-006, IF-013 | `consultant.directory.request`, `consultant.directory.page`, `consultant.directory.completed`, `consultant.directory.failure` | ConsultantPlus | чтение каталога | система, операция, страницы, количество, длительность, этап ошибки | запрос и страницы только Verbose, без XML, email и cookie |
| IF-013 | `consultant.user.verification`, `consultant.user.verification.failure` | ConsultantPlus | результат записи SCIM | eventId, операция, режим, статус | без атрибутов УЗ и секретов |
| IF-003, IF-013 | `scim.settings`, `scim.credentials.rotated`, `scim.reconciled` | Администрирование | настройка доступа, смена ключа, сверка | ID системы, результат операции | ключ и хеш не журналируются |

Операционные требования:

- `DebugLogging__Enabled=false` по умолчанию в production.
- `DebugLogging__Level=Verbose` используется только для incident diagnostics и
  должен сохранять redaction.
- Production delivery должен доказывать внешний log route: platform collector,
  sidecar, syslog, ELK/OpenSearch, Kafka log route или approved equivalent.
