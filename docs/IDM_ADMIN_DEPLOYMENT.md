# IDM admin deployment guide

Документ предназначен для администратора Avanpost IDM и интегратора, который
настраивает один idmMw middleware endpoint для многих целевых систем.
Разработка новых коннекторов описана отдельно в
[CONNECTOR_TEMPLATE.md](CONNECTOR_TEMPLATE.md) и
[CUSTOM_CONNECTOR_DEPLOYMENT.md](CUSTOM_CONNECTOR_DEPLOYMENT.md).

## Назначение

Для штатной SCIM DLL см. [SCIM v2](#scim-v2). Для скриптов и обработчиков
idmMw принимает события Avanpost IDM на одном endpoint:

```text
POST /webhooks/avanpost
```

Один запрос адресован одной целевой системе. Для работы с несколькими
системами IDM отправляет несколько запросов в тот же endpoint и меняет только
`targetSystem`. Значение `targetSystem` должно совпадать с `TargetSystem.name`
в idmMw.

Пример:

| IDM operation                            | Target system in idmMw            | `targetSystem` в webhook |
| ---------------------------------------- | --------------------------------- | ------------------------ |
| Создать пользователя в Zabbix prod       | `TargetSystem.name=zabbix-prod`   | `zabbix-prod`            |
| Создать того же пользователя в HR portal | `TargetSystem.name=portal-hr`     | `portal-hr`              |
| Проверить CMDBuild prod                  | `TargetSystem.name=cmdbuild-prod` | `cmdbuild-prod`          |

## Что настраивается в idmMw и в IDM

Сначала настройте целевые системы в idmMw, затем настройте Avanpost IDM на
вызов idmMw.

| Где                  | Что настраивается                                                                                                                              |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| idmMw Admin UI/API   | `TargetSystem`: имя, тип коннектора, URL/секреты/TLS/retryPolicy конкретной целевой системы                                                    |
| Avanpost IDM         | Ресурс и профили в `Интеграции -> Целевые системы`, скрипт обращения к сервису, блок БП или обработчик события, который вызывает idmMw webhook |
| Сетевой периметр/TLS | HTTPS, mTLS, allowlist, reverse proxy или gateway auth для IDM-facing endpoints                                                                |

Сверка выполнена по официальной документации Avanpost IDM 7.8:

- [6.1.4. Настройка интеграции с целевыми системами](https://docs.avanpost.ru/idm/7.8/162170977.html)
- [6.1.6. Настройка сервисов коннекторов](https://docs.avanpost.ru/idm/7.8/162170999.html)
- [6.1.10. Настройка бизнес-процессов](https://docs.avanpost.ru/idm/7.8/162171206.html)
- [6.1.12. Обработка событий](https://docs.avanpost.ru/idm/7.8/162171315.html)

IDM не должен вызывать `/admin/*`: это административный API idmMw. Для IDM
предназначены `/webhooks/avanpost`, read facade `/idm/*` и отдельный профиль SCIM.

## SCIM v2

Перед обновлением остановите запись и старые экземпляры idmMw, сделайте
резервную копию БД. Запустите штатный одноразовый сервис из нового образа:
`idmmw-db-init` для dev или `idmmw-migrate` для HA (см.
[руководство по развёртыванию](CONTAINER_DEPLOYMENT_ADMIN_GUIDE.md)).
Нужны таблицы SCIM и столбец `directoryRevision` у TargetSystem и ScimResource.
Не смешивайте старые и новые процессы. После запуска проверьте /health и /ready.

Административный GET `/admin/target-systems/{id}/scim` возвращает `revision`
прав и `directoryRevision` каталога. Для Fleet используйте один и тот же
`?scope={groupId}` на всех шагах. PATCH настроек и POST `/rotate` требуют обе
версии из последнего ответа. При 409 перечитайте состояние, проверьте изменения
и примените решение заново. Не повторяйте запрос автоматически. В UI смена
Server Group с открытым паролем или изменениями требует подтверждения.
Ключ показывается только при выпуске. При недоступности буфера обмена нажмите
**Show password**: значение снова скроется через 15 секунд.

Переименование системы сохраняет связи. Смена типа, адреса каталога, префикса
управляемых ролей или `scimProfile` отзывает доступ и удаляет связи SCIM
этой системы. Сначала завершите операции и сверку, затем после перенастройки
выпустите новые ключи и выполните импорт в IDM. Для записи настроек требуется
включённая аутентификация администратора и право изменения данного типа.

Один сервис обслуживает несколько ресурсов Avanpost. Для каждого экземпляра
создайте свой TargetSystem и свой ресурс в IDM, даже если обе системы имеют тип
`cmdbuild`. В строке подключения укажите **Base URL**, не адрес `/Users`:

| Ресурс IDM | Url |
| --- | --- |
| CMDB основная | `https://idmmw.example/scim/v2/2d16ebe5-c57a-4b01-9679-eb6f97d131bf/` |
| CMDB филиала | `https://idmmw.example/scim/v2/24d9003a-f251-4cbe-bf24-2b9116df32ce/` |

UUID берётся из конкретной записи, не из типа и не из имени системы. Изменение
имени сохраняет адрес. Смена типа, `baseUrl` или `apiPath` CMDBuild, строки
подключения или `rolePrefix` PostgreSQL сбрасывает привязки и отзывает ключ.
После этого выпустите новый ключ и выполните полную сверку. При замене самой
БД по неизменному адресу заведите новый TargetSystem, чтобы не переиспользовать ID.

### Развёртывание и выдача доступа

1. Перед обновлением сделайте резервную копию БД. Примените миграции
   `npx prisma migrate deploy` для PostgreSQL либо
   `npx prisma db push --schema prisma/schema.sqlite.prisma --skip-generate`
   для SQLite. Используйте клиент Prisma и сборку для выбранного провайдера.
2. Настройте вход администраторов (`ADMIN_AUTH_ENABLED=true`), HTTPS и
   `SCIM_PUBLIC_ORIGIN=https://idmmw.example` без пути и параметров на всех репликах.
   Оставьте переменную пустой для отключения. При завершении TLS на прокси
   задайте только адреса доверенных прокси в `SCIM_TRUSTED_PROXY_CIDRS` через запятую
   (IPv4/CIDR или точный IP). Прокси должен перезаписывать `X-Forwarded-Proto`,
   передавать `Authorization` и путь без изменений. Не открывайте прямой HTTP-порт
   клиентам, исключите заголовки авторизации и значения фильтров из access logs.
3. Перезапустите сервис. В **Target Systems** в строке нужной системы нажмите
   **SCIM**. Скопируйте **Base URL**, **User**, нажмите **Generate password**.
   Пароль доступен только в этом диалоге до закрытия; поместите его в защищённую
   часть строки подключения. **Rotate password** немедленно отзывает старый ключ.
   Не используйте пароль администратора или пароль целевой системы.
4. Включите **SCIM enabled**, оставьте **Read only**, нажмите **Save**. Для
   управления доступом нужна роль записи данного типа. При отключении TargetSystem
   прекращаются и чтение, и запись. Для отзыва только SCIM снимите **SCIM enabled**.

### Настройка ресурса в Avanpost

В `Интеграции -> Целевые системы` откройте ресурс, вкладку **Атрибуты ресурса**.
В **Библиотека коннекторов** выберите установленную `Scim.ProvisioningConnector.dll`.
В **Строка подключения -> Редактировать** задайте параметры по форме заказчика:

| Поле | Значение |
| --- | --- |
| Url | Base URL из idmMw с завершающим `/` |
| User, Password | Отдельная пара из диалога этой системы |
| Support | `0` (Partial) |
| UpdateMethod | `1` (PATCH, не PUT) |
| Version | `1` означает SCIM v2, `0` означает v1 |
| Readonly | `true` для сверки, затем `false` для разрешённой записи |

На первом подключении выберите один поток синхронизации. Проверьте загрузку
схем, УЗ, прав и пагинацию. Скриншоты подтверждают параметры формы, но не
HTTP-контракт конкретной DLL. До разрешения записи убедитесь на тестовом ресурсе,
что DLL использует HTTP Basic поверх HTTPS, сохраняет UUID в пути и отправляет
поддерживаемый PATCH. Снимите **Read only**, отметьте конкретные операции в **Directory access**,
сохраните и повторно откройте настройки. Только после этого переключите
`Readonly=false` в IDM. Не дублируйте те же операции параллельным webhook.
Проверьте две системы с одинаковым тестовым логином: выдача права в A и
блокировка в B не должны менять УЗ в соседней системе.

### Поддерживаемые операции и диагностика

Это профиль SCIM v2, не полная реализация всех операций. Общие GET:
`ServiceProviderConfig`, `Schemas`, `ResourceTypes`, `Users`, `Users/{id}`.
Пагинация: `startIndex` с 1, `count` по умолчанию 100, максимум 500.
Фильтр `eq` с двойными кавычками для `userName`, `id`, `externalId` и
`displayName` группы. Используйте непрозрачный `externalId` без персональных
данных: идентификаторы хранятся в таблице соответствий как строки.

Параметры `attributes` и `excludedAttributes` выбирают верхнеуровневые поля,
включая `emails.value`; одновременно их задавать нельзя. `id` и `schemas` сохраняются.
Чтение включает поиск и получение по ID. При наличии Groups доступно чтение состава.
POST создаёт пустую группу, членство меняется отдельным PATCH.

| Тип | Users: создание / профиль / active / пароль / удаление | Groups: создание / имя / участники / удаление | Условия |
| --- | --- | --- | --- |
| cmdbuild | да / да / да / да / нет | да / да / да / нет | Вместо удаления УЗ явно передавайте active=false |
| postgres-role | да / нет / да / да / флаг | да / нет / да / флаг | Роли LOGIN и NOLOGIN, членство GRANT/REVOKE |
| mssql-login | да / нет / да / да / флаг | да / нет / да / флаг | SQL Login и одноимённый Database User; только Database Roles |
| zabbix | да / да / да / да / да | да / да / да / да | Для создания: roleId, enableGroupId и disableGroupId. Последние две группы зарезервированы для active |
| passwork | да / да / да / нет / да | да / да / да / да | Блокировка через block/unblock, нужны isBlocked и идентификаторы групп пользователя |
| linux, SSH | да / нет / да / да / флаг | нет / нет / условно / нет | Только дополнительные POSIX-группы с managedGroupPrefix |
| linux, агент или Fleet | да / нет / да / да / флаг | нет / нет / нет / нет | Для Fleet отдельный URL на Server Group |
| rest, db | по профилю, без пароля | по профилю | Только явный scimProfile, пример ниже |
| fake | да / да / да / нет / да | да / да / да / да | Только вне production, данные SCIM независимы от webhook |
| consultant-plus | да / да / нет / только запрос сброса / флаг | нет | Включить directoryEnabled, настроить пути и права. Для удаления нужен scimDeleteEnabled |

Матрица показывает возможности адаптера, а не факт проверки конкретной версии
продукта или прав технической УЗ. При обновлении прежние ключи не получают
ни одной операции записи автоматически. Новые операции нужно отмечать явно.
Установка флага `physicalDeleteEnabled=true` или `physicalRoleDeleteEnabled=true` (для ConsultantPlus: `scimDeleteEnabled=true`)
в настройках коннектора необходима для соответствующих пометок «флаг»:
дополнительно разрешите `user.delete` или `group.delete` в SCIM.
Если в вашей политике запрещено удаление, не отмечайте эти операции.
Для `user.create` обязательный пароль SQL/Linux/Zabbix передаётся при создании;
`user.password` отдельно разрешает смену пароля. Пароль никогда не возвращается.

Для CMDBuild передавайте `userName` (до 40 символов), `displayName` (поле
`description`), один адрес в `emails`, `active` и при необходимости `password`.
При создании действует настройка группы по умолчанию. Для сверки прав idmMw
запрашивает `GET /users?detailed=true`: краткий ответ не содержит `userGroups`.
Изменяйте права через `Groups/{id}` по одному участнику за PATCH, не через
атрибут `User.groups`. В `members.value` указывайте SCIM ID пользователя из той же системы.
Пример тела запроса с типом `application/scim+json`:

```json
{
  "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
  "Operations": [{"op": "add", "path": "members", "value": [{"value": "d16a299c-6657-40f8-83d1-d818cbac21e4"}]}]
}
```

Для снятия права замените `add` на `remove`. Блокировка: PATCH `Users/{id}`
с операцией `{"op":"replace","path":"active","value":false}`. DELETE не
подменяется блокировкой. Один PATCH меняет один атрибут или одного участника.
PUT включается только для fake (замена профиля пользователя или группы без участников).
Bulk, SCIM v1 и переименование SQL-ролей не поддерживаются.

### SQL: пространства имён и права

Укажите непересекающиеся `rolePrefix` (PostgreSQL) или `loginPrefix` (MSSQL)
и `managedRolePrefix` для групп. Например, передавайте уже полное `userName=acct_ivan`
и `displayName=app_readers`. PostgreSQL без префикса групп остаётся каталогом
пользователей только для чтения. NOLOGIN с префиксом логина означает заблокированную
УЗ, а не группу. Идентичность определяется OID; в MSSQL задайте `defaultDatabase`,
идентичность определяется БД и SID. Не используйте общие префиксы для системных
ролей. Даже при `rolePolicyMode=idm-full-control` SCIM не выходит за границы каталога.

Выдача отдельных прав не является членством в группе. Для расширения разрешите
`user.permissions`, выберите `permissionPolicyMode=managed-allowlist` и заполните
`allowedPermissions` точными тройками action, permission, scope. Разрешения на
GRANT и REVOKE независимы. Альтернатива `idm-full-control` не проверяет список.
По умолчанию расширение выключено. Пример PATCH Users/{id} для PostgreSQL:

```json
{
  "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
  "Operations": [{
    "op": "add",
    "path": "urn:idmmw:params:scim:schemas:extension:database:2.0:User:permissions",
    "value": [{"action":"GRANT","permission":"SELECT","scope":"TABLE::public.reports"}]
  }]
}
```

В MSSQL используйте `OBJECT::dbo.reports`. Сокращённое `schema.table` раскрывается
до TABLE:: или OBJECT:: перед проверкой политики. Если DLL не поддерживает
расширения, используйте членство в роли с заранее выданными правами.
Пароль и прямые права не читаются обратно через Users: проверяйте права в БД.

### Linux и Linux Fleet

Задайте `loginPrefix`. Для SSH обязательны проверенный отпечаток сервера и
права на `getent passwd`, `sudo -n passwd -S -a` плюс штатные команды управления УЗ.
Статус соответствует блокировке пароля (P/L/NP), а не проверке входа SSH-ключом.
Для дополнительных групп нужны `getent group` и отдельное разрешение на
`sudo -n gpasswd -a/-d`; не выдавайте его без проверки sudoers. Агент должен
отдавать полный массив с `uid`, `login`, `enabled` в GET /users.
В режиме Fleet выберите Server Group в диалоге SCIM, скопируйте URL
`/scim/v2/{targetId}~{groupId}/`, выпустите отдельный ключ. Инвентарь через
SCIM не меняется. Для записи не допускается пересечение активных групп хостов.
Расхождение логинов или статусов требует ручной сверки всех хостов. При частичном
выполнении автоматического отката нет.

### Профили REST и DB

Пример `scimProfile` для DB с уникальными идентификаторами и именами, колонкой
состояния boolean и уникальной парой person/team в таблице связей:

```json
{
  "users":{"resource":"people","id":"id","name":"uname","active":"enabled","description":"label"},
  "groups":{"resource":"teams","id":"id","name":"title"},
  "members":{"resource":"team_links","user":"person","group":"team"},
  "operations":["user.create","user.update","user.active","group.members"]
}
```

Для REST задайте пути вида `/people` вместо таблиц. GET коллекции должен возвращать
**полный** массив или `{"data":[...]}` без скрытой пагинации. POST выполняется
на коллекции, PATCH/DELETE по пути с ID, добавление и удаление связей через
POST/DELETE коллекции связей с парой идентификаторов. Источники, поля и разрешённые
операции определяет администратор, не запрос IDM. Смена источника отзывает ключ.

Для REST возвращайте весь каталог массивом объектов или в поле `data`.
Допустимы `next: null` и числовые `total`/`totalResults` на верхнем уровне
или в `meta`, равные длине массива. Неизвестная обёртка, продолжение или
расхождение количества дают 502, а не подтверждение отсутствия объекта.
Для Zabbix изменение членства в отключённой группе и её удаление требуют
также `user.active`.

### ConsultantPlus через SCIM

Email служит контактным адресом. Не передавайте противоречивые идентификаторы
в `login`, `managedLogin`, `username`, `pureLogin`, `id` и `userId`.
Проверка формы команды до отправки не требует ручной сверки.

1. В **Target Systems → Edit** выберите `consultant-plus`. Настройте HTTPS-адреса,
   `loginEnv`, `passwordEnv` и префикс без `#` (по умолчанию логин оператора).
   Включите **Read user directory (admusrlist)**, сохраните и нажмите **Test**.
   При успехе в ответе есть число записей и страниц. Тест не создаёт УЗ.
2. В **SCIM** выпустите отдельный ключ для этой системы, начните с **Read only**.
   Сверьте `GET Users` и `GET Users?filter=userName%20eq%20%22operator%23test%22`.
   `userName` равен полному `managedLogin` вида `operator#test`, не email и не
   `pureLogin`. Кодируйте `#` как `%23` в URL. Для последующих вызовов
   `Users/{id}` используйте возвращённый idmMw UUID, не логин.
3. Задайте пути и шаблоны POST в формате `form` по примеру ниже. Снимите
   **Read only**, отметьте только необходимые операции и сохраните.
   Разрешения webhook не предоставляют права на запись через SCIM.

| Разрешение SCIM | Настройка и действие |
| --- | --- |
| `user.create` | `userCreatePath`, `admadd`. Обязательны полный `userName` и один `emails[].value`. В CGI уходит `pureLogin`. |
| `user.update` | `userUpdatePath`, `admupd`. PATCH одного поля: `displayName` (ФИО) или `emails`. Второе поле берётся из каталога. Логин не меняется. |
| `user.resetPassword` | `userChangePasswordPath`, отдельная команда PATCH ниже. Нужен текущий email. |
| `user.delete` | `userDeletePath`, `admdel` и **Allow physical deletion via SCIM** (`scimDeleteEnabled=true`). Удаление не подменяется блокировкой. |

Пример `POST Users`:

```json
{
  "schemas": ["urn:ietf:params:scim:schemas:core:2.0:User"],
  "userName": "operator#test",
  "displayName": "Тестовая запись",
  "emails": [{"value": "test@example.org"}]
}
```

Запрос сброса `PATCH Users/{id}` (расширение idmMw, нужна поддержка клиентом):

```json
{
  "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
  "Operations": [{
    "op": "replace",
    "path": "urn:idmmw:params:scim:schemas:extension:consultant-plus:2.0:User:resetPassword",
    "value": true
  }]
}
```

Команда не возвращается в ресурсе. `changePassword.supported=false`: установить
пароль через SCIM нельзя. Если для обновления и сброса настроен один и тот же
`admupd` с одинаковым шаблоном, CGI получает одинаковые запросы при одинаковых
данных. Повторный PATCH без изменения профиля не вызывает CGI. Права idmMw различают команды, но не гарантируют различие эффектов в
ConsultantPlus. До проверки на своём стенде не разрешайте операции с нежелательными
побочными эффектами. Успех означает приём запроса CGI и сверку профиля, а не
подтверждение смены пароля или доставки письма.

Не передавайте `active`: `online` и `sessions` не показывают блокировку. SCIM
не предоставляет `user.disable`, `user.enable`, PUT и Groups. Настроенные
`user.disable` и `user.lock` через webhook по-прежнему вызывают `admdismiss`.
Разблокировка не подтверждена.

Чтение, в том числе поиск, проверяет все страницы `admusrlist` перед выдачей
результата. `userListPageSize` от 1 до 500 (по умолчанию 25), максимум 2000
страниц. `existingusers` задаёт число записей, а не лимит лицензий. При HTTP 401/403
на чтении возможен один перезапуск чтения с первой страницы. Некорректный XML,
дубли пользователей или неполная выдача приводят к ошибке, а не к пустому списку.
В диагностике смотрите `consultant.directory.completed`, `consultant.directory.failure`,
`consultant.user.verification` и `consultant.user.verification.failure`; временный
Verbose добавляет `consultant.directory.request` и `consultant.directory.page`.

### Сверка и диагностика

Запись синхронная, без очереди webhook и автоматического повтора DLQ. Только
после чтения созданной УЗ возвращаются 201 и Location. При тайм-ауте, 502 или
503 сначала выполните сверку по `userName`: запрос мог выполниться на стороне
назначения. Повторное создание существующего логина даёт 409. Для расследования
сопоставьте `X-Request-Id` с `eventId` события `scim.completed` в логах.
При **Writes paused** сопоставьте идентификатор и операцию, проверьте целевую
систему, устраните частичный результат. **Confirm reconciliation** только снимает
блокировку записи по текущему идентификатору; не выполняет повтор или откат.
GET доступен во время сверки. Незавершённая запись сохраняется после рестарта.
Нельзя подтвердить устаревший `pending` или снять блокировку при действующей
операции. В UI сначала сохраните либо отмените изменения прав.

Отдельный случай: **Directory paused** (`linux:uid-review:...`). Для Linux SSH
и remote-agent вне Fleet привязка теперь учитывает пару UID и логина: повторное
использование UID другим логином не переносит права и внешний ID. Старые связи
только по UID блокируют и чтение, и запись (409). Сверьте учётные записи с IDM,
нажмите **Confirm reconciliation**, заново импортируйте пользователей. Удаляются
только прежние связи UID, не учётные записи Linux. Fleet использует логин.

Ищите `scim.config.conflict` (конфликт версий), `scim.directory.changed`
(смена каталога), `scim.identity.conflict`, `scim.validation.failed`,
`scim.directory.incomplete`, `connector.groupMapping.failed` и
`scim.reconciliation.required`. Не включайте в логи тела запросов и пароли.
Временный Verbose добавляет `scim.request` без значений фильтров и тела.
401: проверьте пару и UUID; 403: HTTPS/прокси и режим чтения; 404: путь, ID
или глобальное отключение; 405: неподдерживаемый метод.

Локальная проверка: `npm run test:scim` (SQLite) и
`npm run test:scim -- --postgres` (временный PostgreSQL в Docker).
Требуются OpenSSL и Chrome. Не запускайте параллельно: тесты генерируют
Prisma Client и пересобирают приложение. Две CMDBuild моделируются на уровне
HTTP. ConsultantPlus проверяется на локальном HTTPS-эмуляторе с 503 УЗ,
без внешнего входа и отправки писем. Для полностью локального прогона оставьте
`SCIM_SMOKE_CMDB_CONFIG` и `SCIM_SMOKE_LINUX_CONFIG` незаданными. Необязательный `SCIM_SMOKE_CMDB_CONFIG` с JSON конфигурации добавляет
проверку реальной CMDBuild только на чтение. Не сохраняйте его в Git.

## Создание TargetSystem

Создайте отдельную запись `TargetSystem` для каждой управляемой системы.

Admin UI:

```text
http://localhost:3010/ -> Target Systems -> Create
```

Admin API:

```bash
curl -X POST http://localhost:3010/admin/target-systems \
  -H "Content-Type: application/json" \
  -d '{
    "name": "zabbix-prod",
    "type": "zabbix",
    "label": "Zabbix Production",
    "config": {
      "baseUrl": "https://zabbix.example.local",
      "apiToken": "REPLACE_WITH_SECRET",
      "timeout": 15000,
      "retryPolicy": {
        "maxRetries": 5,
        "baseDelayMs": 1000,
        "maxDelayMs": 30000,
        "dlqLeaseSeconds": 600,
        "jitter": true
      },
      "tls": {
        "enabled": true,
        "caPath": "/etc/idmmw/tls/zabbix-ca.crt",
        "certPath": "/etc/idmmw/tls/idmmw-client.crt",
        "keyPath": "/etc/idmmw/tls/idmmw-client.key",
        "serverName": "zabbix.example.local",
        "rejectUnauthorized": true
      }
    },
    "enabled": true
  }'
```

Passwork example:

```bash
curl -X POST http://localhost:3010/admin/target-systems \
  -H "Content-Type: application/json" \
  -d '{
    "name": "passwork-prod",
    "type": "passwork",
    "label": "Passwork Production",
    "config": {
      "baseUrl": "https://passwork.example.local",
      "accessToken": "REPLACE_WITH_SECRET",
      "responseFormat": "raw",
      "timeout": 30000,
      "retryPolicy": {
        "maxRetries": 5,
        "baseDelayMs": 1000,
        "maxDelayMs": 30000,
        "dlqLeaseSeconds": 600,
        "jitter": true
      },
      "tls": {
        "enabled": true,
        "caPath": "/etc/idmmw/tls/passwork-ca.crt",
        "serverName": "passwork.example.local",
        "rejectUnauthorized": true
      }
    },
    "enabled": true
  }'
```

Правила:

- `name` - стабильный routing key для IDM; именно это значение указывается в
  `targetSystem`.
- `type` - тип коннектора (`zabbix`, `cmdbuild`, `passwork`, `rest`, `db`,
  `fake`, `consultant-plus`, `postgres-role`, `mssql-login`, `linux` или
  другой зарегистрированный connector type).
- `config` хранит параметры конкретного инстанса целевой системы.
- После create/update/delete idmMw автоматически перезагружает registry;
  перезапуск приложения для изменения `TargetSystem.config` не нужен.

CMDBuild user create diagnostics:

- `cmdbuild` использует REST v3 IAM endpoint `POST /users` для `user.create`.
- Для роли пользователя приоритет имеет CMDBuild field
  `userGroups: [{"_id": <roleId>}]` во входящем payload.
- Fallback-группа настраивается в `TargetSystem.config` через
  `defaultUserGroupEnabled=true`, `defaultUserGroupMode=id|name` и
  `defaultUserGroupValue=<roleId-or-roleName>`. Старое поле
  `defaultUserGroupId` только читается как legacy-конфигурация и UI его больше
  не пишет.
- Generic IDM field `groups` мапится в CMDBuild `userGroups` только если
  включено `incomingGroupsEnabled=true`; `incomingGroupsMode=id|name` задает,
  считать элементы `groups` готовыми role `_id` или exact role `name`. Для
  `name` idmMw выполняет lookup `GET /roles` и в `POST /users` отправляет
  найденный `_id`. Само поле `groups` никогда не передается дальше в
  CMDBuild `/users`: если маппинг выключен, оно удаляется из outbound payload.
  Пустые значения `groups` игнорируются; если настроена fallback-группа, она
  будет применена. Нестроковые, нечисловые и не соответствующие выбранному
  режиму элементы `groups` отклоняются controlled error вида
  `Invalid groups.id: expected string or number` или
  `Invalid groups item: expected string, number or object with id/name/code`.
- Common group mapping поля `groupMappingEnabled`, `groupMappingMode` и
  `defaultGroups` для `cmdbuild` не поддерживаются; используйте только
  `defaultUserGroup*` и `incomingGroups*`.
- Для отображаемого имени используйте `description`. Поля `firstName` и
  `lastName` передаются в CMDBuild как есть и не собираются idmMw в
  `description`.

Common IDM group mapping:

- Для group-aware коннекторов входящее `payload.data.groups` может быть массивом
  строк/чисел или объектов `{ "id": "..." }`, `{ "name": "..." }`,
  `{ "code": "..." }`.
- Общие настройки `TargetSystem.config`: `groupMappingEnabled=true`,
  `groupMappingMode=id|name|code`, `defaultGroups=[...]`.
- `defaultGroups` применяются только когда `groupMappingEnabled=true`; при
  выключенном mapping common `groups` и `defaultGroups` игнорируются.
- `postgres-role` и `mssql-login` применяют включенный mapping как роли,
  назначаемые пользователю при `user.create`/`user.update`.
  MSSQL проверяет роли и permissions перед изменением, применяет изменения
  в транзакции. Конфликт с существующим пользователем БД не даёт его присвоить.
- `linux` сохраняет прежние поля `serverGroups`, `posixGroups` и независимое
  `defaultGroups` для POSIX default groups; при включенном generic mapping
  укажите `groupMappingTarget=posix|server` явно в Fleet. Новый выбор по умолчанию
  в форме: `posix`. В прежних настройках без значения подтвердите назначение:
  POSIX-группы учётной записи или Server Groups для выбора узлов. При совпадении
  с явно заданными группами дубликаты удаляются.
- `passwork` до `user.create` резолвит user group и после успешного создания
  вызывает membership endpoint `/user-groups/{id}/add-users`. Raw `groups` в
  `/users` не передается; если group lookup неуспешен, пользователь не
  создается. Для назначения используется только ID из ответа создания.
  Ошибка назначения после создания требует сверки пользователя и его групп,
  даже если HTTP-статус назначения был 200.
- Для коннекторов без group semantics generic `groups` не является общим
  разрешением на выдачу прав.

- При временном `Verbose` debug для `targetSystem=CMDB` логи содержат:
  `cmdbuild.user.create.diagnostic` с shape payload (`hasPassword`,
  `hasUserGroups`, `userGroupIds`, hints) и
  `cmdbuild.request.failure.details` с safe `requestSummary`/`responseSummary`.
  Это должно быть первым источником диагностики для `POST /users 500`; если
  CMDBuild вернул пустой или generic response, смотрите серверный
  `cmdbuild.log`.

PostgreSQL roles example:

```bash
curl -X POST http://localhost:3010/admin/target-systems \
  -H "Content-Type: application/json" \
  -d '{
    "name": "postgres-prod",
    "type": "postgres-role",
    "label": "PostgreSQL prod roles",
    "config": {
      "connectionString": "postgresql://idm_admin:REPLACE_WITH_SECRET@postgres.example.local:5432/postgres",
      "rolePrefix": "idm_",
      "managedRolePrefix": "app_",
      "rolePolicyMode": "managed-namespace",
      "permissionPolicyMode": "managed-allowlist",
      "defaultDatabase": "appdb",
      "defaultLogin": true,
      "defaultRoles": ["app_read"],
      "defaultPermissions": [
        {
          "action": "GRANT",
          "permission": "SELECT",
          "scope": "SCHEMA::public"
        }
      ],
      "allowedPermissions": [
        {
          "action": "GRANT",
          "permission": "UPDATE",
          "scope": "TABLE::public.customer"
        }
      ],
      "physicalDeleteEnabled": false,
      "physicalRoleDeleteEnabled": false,
      "statementTimeoutMs": 30000,
      "tls": {
        "enabled": true,
        "caPath": "/etc/idmmw/tls/postgres-ca.crt",
        "serverName": "postgres.example.local",
        "rejectUnauthorized": true
      }
    },
    "enabled": true
  }'
```

`postgres-role` управляет реальными PostgreSQL roles: `user.create` выполняет
`CREATE ROLE ... LOGIN PASSWORD ...`, `user.changePassword` выполняет
`ALTER ROLE ... PASSWORD ...`, а `user.delete` по умолчанию безопасно
отключает вход через `NOLOGIN`. Физический `DROP ROLE` выполняется только при
`physicalDeleteEnabled=true`. `group.create` создаёт group role через
`CREATE ROLE ... NOLOGIN`; `group.addMember` и `group.removeMember` выполняют
`GRANT <role> TO <login>` и `REVOKE <role> FROM <login>`. `group.delete`
выполняет `DROP ROLE` только при `physicalRoleDeleteEnabled=true`.

`postgres-role` применяет `defaultRoles` и `defaultPermissions` только при
`user.create`. Для `user.update` применяются только `payload.data.roles` и
`payload.data.permissions`.

По умолчанию connector работает в безопасном режиме:

- `rolePolicyMode=managed-namespace` разрешает IDM назначать только роли,
  начинающиеся с `managedRolePrefix`, а если он не задан - с `rolePrefix`, а
  если оба не заданы - с `idm_`.
- `permissionPolicyMode=managed-allowlist` разрешает payload permissions только
  из `defaultPermissions` и `allowedPermissions`.
- `group.search` возвращает только роли из управляемого namespace, а не все
  PostgreSQL roles.

Если нужно передать IDM полный контроль над PostgreSQL roles/permissions,
задайте:

```json
{
  "rolePolicyMode": "idm-full-control",
  "permissionPolicyMode": "idm-full-control"
}
```

В этом режиме idmMw выполняет синтаксическую проверку идентификаторов и
permissions, но не ограничивает роли namespace/allowlist. Используйте его
только если в IDM настроены собственные правила согласования, а DB service
account ограничен минимально необходимыми правами.

Permissions поддерживают действия `GRANT` и `REVOKE`; SQL Server-style `DENY` в
PostgreSQL не поддерживается. Scope: `DATABASE`, `SCHEMA::<name>`,
`TABLE::<schema>.<table>`, `SEQUENCE::<schema>.<sequence>`,
`FUNCTION::<schema>.<function>`. Для `DATABASE` используется
`defaultDatabase`, а если он не задан - `current_database()`.

Пример payload для PostgreSQL roles и permissions:

```json
{
  "eventId": "idm-postgres-create-001",
  "operation": "user.create",
  "targetSystem": "postgres-prod",
  "payload": {
    "data": {
      "login": "ivanov",
      "password": "REPLACE_WITH_PASSWORD_FROM_IDM",
      "roles": ["app_writer"],
      "permissions": [
        {
          "action": "GRANT",
          "permission": "UPDATE",
          "scope": "TABLE::public.customer"
        }
      ]
    }
  }
}
```

Пример payload для PostgreSQL group role membership:

```json
{
  "eventId": "idm-postgres-group-add-001",
  "operation": "group.addMember",
  "targetSystem": "postgres-prod",
  "payload": {
    "data": {
      "login": "ivanov",
      "role": "app_writer"
    }
  }
}
```

MSSQL logins example:

```bash
curl -X POST http://localhost:3010/admin/target-systems \
  -H "Content-Type: application/json" \
  -d '{
    "name": "mssql-prod",
    "type": "mssql-login",
    "label": "MSSQL prod logins",
    "config": {
      "connectionString": "Server=mssql.example.local,1433;Database=master;User Id=idm_admin;Password=REPLACE_WITH_SECRET;",
      "loginPrefix": "idm_",
      "defaultDatabase": "appdb",
      "defaultDatabaseRoles": ["app_reader"],
      "defaultPermissions": [
        {
          "action": "GRANT",
          "permission": "SELECT",
          "scope": "SCHEMA::dbo"
        }
      ],
      "physicalDeleteEnabled": false,
      "physicalRoleDeleteEnabled": false,
      "statementTimeoutMs": 30000,
      "tls": {
        "encrypt": true,
        "trustServerCertificate": false
      }
    },
    "enabled": true
  }'
```

`mssql-login` управляет SQL Server logins, database users, database roles и
database permissions. `user.create` выполняет `CREATE LOGIN`, `CREATE USER`,
назначает роли через `ALTER ROLE ... ADD MEMBER` и применяет `GRANT`, `DENY`
или `REVOKE` для scopes `DATABASE`, `SCHEMA::<name>` и
`OBJECT::<schema>.<object>`. `user.delete` по умолчанию безопасно отключает
login через `ALTER LOGIN ... DISABLE`; физический `DROP USER`/`DROP LOGIN`
выполняется только при `physicalDeleteEnabled=true`. `group.delete` выполняет
`DROP ROLE` только при `physicalRoleDeleteEnabled=true`.

Пример payload для назначения ролей и прав:

```json
{
  "eventId": "idm-mssql-create-001",
  "operation": "user.create",
  "targetSystem": "mssql-prod",
  "payload": {
    "data": {
      "login": "ivanov",
      "password": "REPLACE_WITH_PASSWORD_FROM_IDM",
      "database": "appdb",
      "roles": ["app_writer"],
      "permissions": [
        {
          "action": "GRANT",
          "permission": "UPDATE",
          "scope": "OBJECT::dbo.Customer"
        }
      ]
    }
  }
}
```

Для локальной live-проверки можно подготовить отдельный SQL Server Developer
container `idmmw-mssql-target` и `TargetSystem(name=mssql-docker-login,
type=mssql-login)`. После проверки подготовленные image/container/volume не
удаляйте, чтобы использовать их для последующих регрессий.

Linux via SSH sudo example:

```bash
curl -X POST http://localhost:3010/admin/target-systems \
  -H "Content-Type: application/json" \
  -d '{
    "name": "linux-prod-ssh",
    "type": "linux",
    "label": "Linux prod via SSH sudo",
    "config": {
      "provider": "ssh-sudo",
      "host": "linux.example.local",
      "port": 22,
      "username": "idm",
      "privateKey": "REPLACE_WITH_PRIVATE_KEY_OR_SECRET_VALUE",
      "hostFingerprint": "SHA256:REPLACE_WITH_HOST_KEY_FINGERPRINT",
      "sudoMode": "passwordless",
      "defaultShell": "/bin/bash",
      "defaultHomeBase": "/home",
      "defaultGroups": ["users"],
      "physicalDeleteEnabled": false,
      "timeoutMs": 30000
    },
    "enabled": true
  }'
```

Linux via remote agent example:

```bash
curl -X POST http://localhost:3010/admin/target-systems \
  -H "Content-Type: application/json" \
  -d '{
    "name": "linux-prod-agent",
    "type": "linux",
    "label": "Linux prod via remote agent",
    "config": {
      "provider": "remote-agent",
      "baseUrl": "https://linux-agent.example.local",
      "apiToken": "REPLACE_WITH_SECRET",
      "allowedHosts": ["linux-agent.example.local"],
      "defaultShell": "/bin/bash",
      "defaultHomeBase": "/home",
      "defaultGroups": ["users"],
      "physicalDeleteEnabled": false,
      "timeoutMs": 30000,
      "tls": {
        "enabled": true,
        "caPath": "/etc/idmmw/tls/linux-agent-ca.crt",
        "serverName": "linux-agent.example.local",
        "rejectUnauthorized": true
      }
    },
    "enabled": true
  }'
```

Linux fleet via SSH sudo example:

```bash
curl -X POST http://localhost:3010/admin/target-systems \
  -H "Content-Type: application/json" \
  -d '{
    "name": "linux-prod-fleet",
    "type": "linux",
    "label": "Linux prod fleet",
    "config": {
      "provider": "ssh-sudo-fleet",
      "diagnosticTargetSystem": "linux-prod-fleet",
      "sudoMode": "passwordless",
      "defaultShell": "/bin/bash",
      "defaultHomeBase": "/home",
      "defaultGroups": ["users"],
      "physicalDeleteEnabled": false,
      "timeoutMs": 30000
    },
    "enabled": true
  }'
```

После создания `linux` target system с `provider=ssh-sudo-fleet` настройте
инвентарь в Admin UI `Target Systems -> Fleet` или через API
`/admin/linux-fleet`:

1. `Credential profile`: `name`, `mode=env|aapm`, `username`,
   `privateKeyRef` и/или `passwordRef`.
2. `Host`: `name`, `host`, `port`, pinned `hostFingerprint`,
   `credentialProfileId`.
3. `Server group`: `code`, `name`, затем назначьте hosts в группу.

Avanpost IDM видит `Server group` как один объект группы/права. В webhook
передавайте logical server groups в `payload.data.serverGroups`; POSIX группы
Linux передавайте отдельно в `payload.data.posixGroups`.

```json
{
  "eventId": "avanpost-linux-create-001",
  "operation": "user.create",
  "targetSystem": "linux-prod-fleet",
  "payload": {
    "data": {
      "login": "ivanov",
      "password": "REPLACE_WITH_PASSWORD_FROM_IDM",
      "serverGroups": ["linux-app"],
      "posixGroups": ["users", "app"]
    }
  }
}
```

Для `mode=env` ref указывается как `env:LINUX_SSH_KEY` или имя переменной
`LINUX_SSH_KEY`; значение хранится только в окружении idmMw. Для `mode=aapm`
ref указывается как `aapm://<secret-id>` или `secret://<secret-id>` и
разрешается через configured IndeedPAM/AAPM client. В production используйте
`ENCRYPTION_ENABLED=true`, чтобы `TargetSystem.config` и inventory metadata
хранились зашифрованно at rest; сами секретные значения в таблицах inventory
не хранятся, только references.

`linux` принимает пароль из IDM для `user.create` и `user.changePassword`.
`provider=ssh-sudo` выполняет только allowlisted lifecycle-команды через SSH,
требует `sudoMode=passwordless` и pinned `hostFingerprint`. Пароли для
`chpasswd` передаются через stdin SSH stream и не должны появляться в command
line. `provider=remote-agent` вызывает HTTP agent endpoints `/health`,
`/schema`, `/users`, `/users/{login}`,
`/users/{login}/password`, `/users/{login}/disable`,
`/users/{login}/enable`. При `apiToken` remote-agent требует `https://` и
`allowedHosts`; redirects с bearer token отключаются. `user.delete` по
умолчанию блокирует и истекает УЗ; `userdel` выполняется только при
`physicalDeleteEnabled=true`. `provider=ssh-sudo-fleet` использует тот же SSH
allowlist, но fan-out выполняется по hosts, назначенным в `serverGroups` на
стороне idmMw; `group.search`, `sync.full` и `sync.incremental` возвращают
logical server groups для синхронизации справочника Avanpost IDM.

ConsultantPlus example:

```bash
curl -X POST http://localhost:3010/admin/target-systems \
  -H "Content-Type: application/json" \
  -d '{
    "name": "consultant-test",
    "type": "consultant-plus",
    "label": "ConsultantPlus Login Surface",
    "config": {
      "baseUrl": "https://login.consultant.ru",
      "apiBaseUrl": "https://cloud.consultant.ru",
      "allowedHosts": ["login.consultant.ru", "cloud.consultant.ru"],
      "loginEnv": "CONSULTANT_PLUS_OPERATOR_LOGIN",
      "passwordEnv": "CONSULTANT_PLUS_OPERATOR_PASSWORD",
      "directoryEnabled": true,
      "userListPath": "/cloud/cgi/online.cgi",
      "userListPageSize": 25,
      "scimDeleteEnabled": false,
      "protectedOperatorLogin": "1393020",
      "managedLoginPrefix": "REPLACE_WITH_OPERATOR_LOGIN",
      "userCreatePath": "/cloud/cgi/online.cgi?",
      "userCreateMethod": "POST",
      "userCreateContentType": "form",
      "userCreatePayload": {
        "req": "admin",
        "op": "admadd",
        "rnd": "${rnd}",
        "login": "${pureLogin}",
        "email": "${email}",
        "fio": "${fullName}"
      },
      "userUpdatePath": "/cloud/cgi/online.cgi?",
      "userUpdateMethod": "POST",
      "userUpdateContentType": "form",
      "userUpdatePayload": {
        "req": "admin",
        "op": "admupd",
        "rnd": "${rnd}",
        "login": "${managedLogin}",
        "email": "${email}",
        "fio": "${fullName}"
      },
      "userChangePasswordPath": "/cloud/cgi/online.cgi?",
      "userChangePasswordMethod": "POST",
      "userChangePasswordContentType": "form",
      "userChangePasswordPayload": {
        "req": "admin",
        "op": "admupd",
        "rnd": "${rnd}",
        "login": "${managedLogin}",
        "email": "${email}",
        "fio": "${fullName}"
      },
      "userBlockPath": "/cloud/cgi/online.cgi?",
      "userBlockMethod": "POST",
      "userBlockContentType": "form",
      "userBlockPayload": {
        "req": "admin",
        "op": "admdismiss",
        "rnd": "${rnd}",
        "logins": "${managedLogin}"
      },
      "userDeletePath": "/cloud/cgi/online.cgi?",
      "userDeleteMethod": "POST",
      "userDeleteContentType": "form",
      "userDeletePayload": {
        "req": "admin",
        "op": "admdel",
        "rnd": "${rnd}",
        "logins": "${managedLogin}"
      },
      "timeout": 15000
    },
    "enabled": true
  }'
```

`consultant-plus` поддерживает `system.test`, `schema.get` и настроенные операции записи:
`user.create`, `user.update`, `user.changePassword`, `user.disable`,
`user.lock`, `user.delete`. По authenticated browser/manual анализу от
2026-07-06 подтвержден cloud admin CGI surface:

- `GET https://cloud.consultant.ru/cloud/cgi/online.cgi?req=admin&op=admusrlist`
  возвращает страницы XML для `user.search`, `user.get`, `user.resolve`, `sync.full`
  и сверки SCIM при `directoryEnabled=true` (по умолчанию выключено).
- `POST https://cloud.consultant.ru/cloud/cgi/online.cgi?` создает
  пользователя form payload `req=admin`, `op=admadd`, `rnd`, `login`, `email`,
  `fio`.
- `POST https://cloud.consultant.ru/cloud/cgi/online.cgi?` меняет
  пользователя или инициирует password reset form payload `req=admin`,
  `op=admupd`, `rnd`, `login=${managedLogin}`, `email`, `fio`. Задать пароль
  через idmMw нельзя: ConsultantPlus генерирует пароль и отправляет его на email
  пользователя.
- `POST https://cloud.consultant.ru/cloud/cgi/online.cgi?` блокирует/отключает
  пользователя form payload `req=admin`, `op=admdismiss`, `rnd`, `logins`.
- `POST https://cloud.consultant.ru/cloud/cgi/online.cgi?` удаляет пользователя
  form payload `req=admin`, `op=admdel`, `rnd`, `logins`.

Для create connector вычисляет `pureLogin` из email/username local-part, поэтому
`lyapin@gkm.ru` отправляется как `login=lyapin`. Для block/delete connector
вычисляет `managedLogin` как `<managedLoginPrefix>#<pureLogin>`, например
`1393020#lyapin`. Если `managedLoginPrefix` не указан, используется
операторский `config.login`. Через webhook передавайте полный логин в
`payload.params.id` для `user.get` или `payload.params.login` для `user.resolve`.
`user.search` фильтрует логины по подстроке `filter`, принимает `offset` с нуля и
`limit` до 500. `sync.full` возвращает `users` и пустой `groups`. Не поддерживаются
enable/unlock, группы и инкрементальная синхронизация. Оператор защищён от изменений.

URL policy is deny-by-default outside ConsultantPlus: `baseUrl`, `apiBaseUrl`
and auth return redirects must use HTTPS and a host from `allowedHosts`.
Configured endpoint paths (`userCreatePath`, `userUpdatePath`, etc.) must be
relative paths such as `/cloud/cgi/online.cgi?`; absolute endpoint URLs are
rejected before HTTP calls.

`user.changePassword` means ConsultantPlus password reset, not setting a
caller-supplied password. `payload.data.password`, `pwd`, `newValue`, and
configured payload templates that reference those fields are rejected. For the
cloud `admupd` flow Avanpost/idmMw must provide `email` plus either
`managedLogin` or attributes from which idmMw derives it. On success idmMw may
return safe metadata only: `passwordKnown=false`, `passwordDelivery=email`,
`passwordAction=reset`, `managedLogin`, and `email`.

Если операторские реквизиты должны приходить из PAM/env, не храните пароль в
DB-backed `TargetSystem.config`. Задайте `loginEnv` и `passwordEnv`, а сами env
пусть будут обычными значениями или `secret://...`, разрешаемыми штатным
`SECRETS_PROVIDER=IndeedPamAapm` на startup:

```json
{
  "loginEnv": "CONSULTANT_PLUS_OPERATOR_LOGIN",
  "passwordEnv": "CONSULTANT_PLUS_OPERATOR_PASSWORD"
}
```

Для configured paths можно использовать placeholders: `{id}`, `{userId}`,
`{login}`, `{username}`, `{email}`, `{pureLogin}`, `{managedLogin}`. Если
placeholder указан, Avanpost payload должен передать соответствующее значение
в `params` или `data`.

Для безопасного browser discovery ConsultantPlus используется Playwright
tooling:

```bash
CONSULTANT_LOGIN='REPLACE_WITH_OPERATOR_LOGIN' \
CONSULTANT_PASSWORD='REPLACE_WITH_CONSULTANT_CREDENTIAL' \
npm run consultant:discover
```

Скрипт пишет redacted report в `/tmp/idmmw-consultant-discover-*` и не
сохраняет cookies, CSRF, session id или пароль в репозитории.
Это dev-only tooling для discovery/live verification; production idmMw runtime
не должен зависеть от браузерной DOM automation. По умолчанию script разрешает
только `login.consultant.ru` и `cloud.consultant.ru`; override делается через
`CONSULTANT_ALLOWED_HOSTS`. `--no-sandbox` и `ignoreHTTPSErrors` включаются
только явно через `CONSULTANT_CHROME_NO_SANDBOX=true` и
`CONSULTANT_IGNORE_HTTPS_ERRORS=true`.

Если ручной вход в браузере успешен, а headless Playwright получает
`WRONG_PASSWORD`, запустите headed trace через system Chrome. Передавайте пароль
через stdin/current process, а не в shell history:

```bash
stty -echo
read -r CONSULTANT_LOGIN
read -r CONSULTANT_PASSWORD
stty echo
export CONSULTANT_LOGIN CONSULTANT_PASSWORD
CONSULTANT_HEADLESS=false \
CONSULTANT_LOGIN_TRACE=true \
CONSULTANT_TRACE_LEVEL=basic \
CONSULTANT_CHROME_EXECUTABLE=/usr/bin/google-chrome \
npm run consultant:discover
```

`CONSULTANT_LOGIN_TRACE=true` добавляет в report безопасный login trace:
форму входа без значений полей, результат `/check-agreement/`, первый
auth-related response и итоговую классификацию причины
`wrong-password`, `agreement-required`, `captcha-or-antiautomation`,
`auth-timeout`, `still-guest` или `cloud-unreachable`. Даже в
`CONSULTANT_TRACE_LEVEL=verbose` cookies, CSRF, auth pid, session id, login и
password редактируются. После успешного headed discovery можно повторить
`consultant:live-cycle` с теми же env.

Для полного live cycle create/update/passwordReset/block/delete используется:

```bash
CONSULTANT_LOGIN='REPLACE_WITH_OPERATOR_LOGIN' \
CONSULTANT_PASSWORD='REPLACE_WITH_SECRET' \
CONSULTANT_API_BASE_URL='https://cloud.consultant.ru' \
npm run consultant:live-cycle
```

`consultant:live-cycle` генерирует двух пользователей `mwtd<run>@gkm.ru` и
`mwtk<run>@gkm.ru`. Первый проходит create -> update -> passwordReset -> block
-> delete. Второй проходит create -> passwordReset и остается в ConsultantPlus.
Логин оставленного пользователя - `managedLogin` вида `<operator>#<pureLogin>`.
Пароль idmMw не знает и не сохраняет: ConsultantPlus отправляет созданный или
сброшенный пароль на email пользователя. Поэтому
`live-cycle-credentials.json` больше не создается; в stdout/report выводятся
`passwordKnown=false` и `passwordDelivery=email`. Delete в live-cycle разрешен
только для пользователя текущего run. Script не принимает
`CONSULTANT_TARGET_PASSWORD` как управляемый пароль и fail-fast отклоняет
`password`, `pwd` или `newValue` в live payload JSON.

Для проверки массового создания и постраничного списка используется:

```bash
CONSULTANT_LOGIN='REPLACE_WITH_OPERATOR_LOGIN' \
CONSULTANT_PASSWORD='REPLACE_WITH_SECRET' \
CONSULTANT_API_BASE_URL='https://cloud.consultant.ru' \
npm run consultant:bulk-pagination
```

По умолчанию `consultant:bulk-pagination` пытается создать 30 временных
пользователей `mwtb<run><NN>@gkm.ru`, проверить `admusrlist` с `pgsize=25` на
страницах 1 и 2, затем удалить всех созданных пользователей. До мутаций есть
gate: если `allowedusers <= pgsize`, свободных слотов меньше запрошенного числа
или после создания общее число пользователей не превысит `pgsize`, скрипт
завершится с `blocked=true` и не создаст пользователей. Количество можно
изменить через `CONSULTANT_BULK_USER_COUNT`, размер страницы - через
`CONSULTANT_BULK_PAGE_SIZE`.

Для точечного создания пользователя через найденный API:

```bash
CONSULTANT_LOGIN='REPLACE_WITH_OPERATOR_LOGIN' \
CONSULTANT_PASSWORD='REPLACE_WITH_SECRET' \
CONSULTANT_API_BASE_URL='https://cloud.consultant.ru' \
CONSULTANT_USER_CREATE_ENDPOINT='/cloud/cgi/online.cgi?' \
CONSULTANT_USER_CREATE_CONTENT_TYPE='form' \
CONSULTANT_USER_CREATE_PAYLOAD_JSON='{"req":"admin","op":"admadd","rnd":"${rnd}","login":"${pureLogin}","email":"${email}","fio":"${fullName}"}' \
npm run consultant:live-create
```

Для update/password-reset/delete/block доступны аналогичные scripts:

```bash
npm run consultant:live-update
npm run consultant:live-change-password
npm run consultant:live-block
npm run consultant:live-delete
```

Для точечной блокировки без поиска пользователя задайте endpoint и явный
идентификатор:

```bash
CONSULTANT_LOGIN='REPLACE_WITH_OPERATOR_LOGIN' \
CONSULTANT_PASSWORD='REPLACE_WITH_SECRET' \
CONSULTANT_API_BASE_URL='https://cloud.consultant.ru' \
CONSULTANT_TARGET_USERNAME='lyapin@gkm.ru' \
CONSULTANT_USER_BLOCK_ENDPOINT='/cloud/cgi/online.cgi?' \
CONSULTANT_USER_BLOCK_CONTENT_TYPE='form' \
CONSULTANT_USER_BLOCK_PAYLOAD_JSON='{"req":"admin","op":"admdismiss","rnd":"${rnd}","logins":"${managedLogin}"}' \
npm run consultant:live-block
```

`consultant:live-block` не выполняет поиск пользователя. Для ConsultantPlus
cloud admin block достаточно `CONSULTANT_TARGET_USERNAME`/`CONSULTANT_TARGET_PURE_LOGIN`
и вычисленного `${managedLogin}`. Если другой endpoint принимает id или email,
используйте соответствующий placeholder в `CONSULTANT_USER_BLOCK_ENDPOINT` и
задайте `CONSULTANT_TARGET_USER_ID`, `CONSULTANT_TARGET_EMAIL` или
`CONSULTANT_TARGET_USERNAME`.

Для Passwork connector v1 управляет пользователями и группами через HTTP API
Passwork: `/api/v1/users`, `/api/v1/user-groups`,
`/api/v1/sessions/current/info`. Он не читает, не расшифровывает и не изменяет
password/vault item secrets. Если в Passwork включено клиентское шифрование и
ваш API flow требует `Passwork-MasterKeyHash`, добавьте
`config.masterKeyHash`; значение маскируется в логах так же, как token/key.
Endpoint groups сверены с официальной документацией Passwork API:
<https://passwork.ru/docs/llm/api-and-integrations/intro.mdx>. Полная схема
конкретной инсталляции Passwork доступна в поставляемом `Api reference.pdf`.

### Локальный live smoke Passwork

Для тестового Passwork стенда можно выполнить полный live smoke коннектора:

```bash
npm run test:passwork-live
```

Скрипт ожидает локальные файлы вне репозитория:

- `../passwork/url.passwork` - содержит URL локального Passwork; если URL ведет
  на `/login`, скрипт использует только origin как `baseUrl`.
- `../passwork/api.passwork` - первая непустая строка содержит Passwork
  `accessToken`/`apiToken`; также поддерживается JSON с `accessToken` и
  `refreshToken`.
- `../passwork/passwork-admin-credentials.txt` - опциональный fallback только
  для локального стенда: если token-файл не является действующей Passwork
  сессией, скрипт получает свежий `accessToken` через `/api/v1/users/login`.

Проверка mutating: скрипт стартует idmMw на временной SQLite DB, создает
`TargetSystem(type=passwork)`, заводит тестового пользователя и группу,
проверяет update/search/get/block/unblock/addMember/removeMember/sync/delete и
всегда удаляет тестовые user/group через cleanup. API token и тестовый пароль не
печатаются в логах скрипта.

Если `ADMIN_AUTH_ENABLED=true`, все `/admin/*` endpoints требуют admin session.
State-changing запросы (`POST`, `PATCH`, `DELETE`) должны передавать
`X-CSRF-Token` из `/auth/session` или ответа login.

### Admin UI RBAC и IdP group mapping

Admin authentication и RBAC разделены:

- `ADMIN_AUTH_MODE=local` включает только локального администратора.
- `ADMIN_AUTH_MODE=sso` включает только вход через SSO providers из
  `ADMIN_AUTH_SSO_PROVIDERS`.
- `ADMIN_AUTH_MODE=both` рекомендуется для production: SSO для операторов,
  local admin как break-glass superadmin.
- `ADMIN_AUTH_SSO_PROVIDERS=header,oidc,saml` включает нужные варианты входа.
  `header` сохраняет reverse proxy/IdP headers, `oidc` и `saml` выполняются
  напрямую в idmMw.

Local admin всегда имеет superadmin-права в idmMw и нужен для первичной
настройки RBAC, исправления ошибочного mapping и восстановления доступа.
Не удаляйте local admin из production-контура; храните
`ADMIN_AUTH_LOCAL_PASSWORD` и `ADMIN_AUTH_SESSION_SECRET` в env secret или AAPM.

`ADMIN_AUTH_ALLOWED_GROUPS` и `ADMIN_AUTH_ALLOWLIST` только разрешают вход в
Admin UI. Они не выдают прав на connector types. Права назначаются в Admin UI:

1. Войти local admin.
2. Открыть `RBAC`.
3. Создать роль, например `linux-operators`.
4. Выбрать `Connector type = linux`.
5. Включить `Read` и при необходимости `Write`.
6. Добавить mapping `IdP group -> Role`, например
   `idmmw-linux-operators -> linux-operators`.
7. Войти через SSO пользователем из этой IdP group.
8. Проверить блок `Effective permissions` и доступ к `Target systems`, `Logs`,
   `Debug`, `DLQ` и connector-specific inventory.

Семантика прав:

- `read`: просмотр target systems этого типа, просмотр logs/debug status,
  enable/disable temporary debug, просмотр DLQ, retry/skip DLQ,
  connector-specific readonly inventory.
- `write`: создание, изменение, удаление и test target systems этого типа,
  изменение connector-specific inventory.

Примеры mappings:

| IdP group               | Local role        | Connector permissions  |
| ----------------------- | ----------------- | ---------------------- |
| `idmmw-zabbix-readers`  | `zabbix-readers`  | `zabbix: read`         |
| `idmmw-linux-operators` | `linux-operators` | `linux: read`          |
| `idmmw-linux-admins`    | `linux-admins`    | `linux: read/write`    |
| `idmmw-cmdbuild-admins` | `cmdbuild-admins` | `cmdbuild: read/write` |

### Прямой OIDC/SAML вход в Admin UI

Для прямого SSO idmMw является приложением, а Avanpost FAM или другой IdP
выполняет аутентификацию пользователя. В FAM используйте раздел приложений:
OpenID Connect application или SAML application. Не используйте раздел external
IdP/user source: он нужен для подключения внешнего IdP к FAM, а не для
подключения idmMw к FAM.

OIDC example:

```env
ADMIN_AUTH_ENABLED=true
ADMIN_AUTH_MODE=both
ADMIN_AUTH_SSO_PROVIDERS=oidc
ADMIN_AUTH_SESSION_SECRET=aapm://idmmw-admin-session-credential
ADMIN_AUTH_LOCAL_USERNAME=admin
ADMIN_AUTH_LOCAL_PASSWORD=aapm://idmmw-admin-local-credential
ADMIN_AUTH_ALLOWED_GROUPS=idmmw-admins,idmmw-linux-operators

ADMIN_AUTH_OIDC_ISSUER_URL=https://fam.example.ru
ADMIN_AUTH_OIDC_CLIENT_ID=idmmw
ADMIN_AUTH_OIDC_CLIENT_SECRET=aapm://idmmw-oidc-client-secret
ADMIN_AUTH_OIDC_REDIRECT_URI=https://idmmw.example.ru/auth/oidc/callback
ADMIN_AUTH_OIDC_SCOPES=openid profile email
ADMIN_AUTH_OIDC_USER_CLAIM=sub
ADMIN_AUTH_OIDC_GROUPS_CLAIM=groups
```

SAML example:

```env
ADMIN_AUTH_ENABLED=true
ADMIN_AUTH_MODE=both
ADMIN_AUTH_SSO_PROVIDERS=saml
ADMIN_AUTH_SESSION_SECRET=aapm://idmmw-admin-session-credential
ADMIN_AUTH_LOCAL_USERNAME=admin
ADMIN_AUTH_LOCAL_PASSWORD=aapm://idmmw-admin-local-credential
ADMIN_AUTH_ALLOWED_GROUPS=idmmw-admins,idmmw-linux-operators

ADMIN_AUTH_SAML_ENTRYPOINT=https://fam.example.ru/saml/login
ADMIN_AUTH_SAML_ISSUER=https://idmmw.example.ru/saml/metadata
ADMIN_AUTH_SAML_CALLBACK_URL=https://idmmw.example.ru/auth/saml/acs
ADMIN_AUTH_SAML_IDP_ISSUER=https://fam.example.ru/saml
ADMIN_AUTH_SAML_IDP_CERT=aapm://fam-saml-idp-cert
ADMIN_AUTH_SAML_SP_CERT=aapm://idmmw-saml-sp-cert
ADMIN_AUTH_SAML_SP_PRIVATE_KEY=aapm://idmmw-saml-sp-private-key
ADMIN_AUTH_SAML_USER_ATTRIBUTE=nameID
ADMIN_AUTH_SAML_GROUPS_ATTRIBUTE=groups
```

OIDC callback URL: `/auth/oidc/callback`.
SAML ACS URL: `/auth/saml/acs`.
SAML SP metadata URL: `/auth/saml/metadata`.

SAML работает только в SP-initiated режиме: вход начинается с
`GET /auth/saml/login`, а ACS принимает только assertion с валидным
`InResponseTo`, соответствующим ранее выпущенному AuthnRequest. IdP-initiated
SSO не поддерживается. `ADMIN_AUTH_SAML_IDP_ISSUER` должен совпадать с issuer
IdP из SAML response.

В API статуса сессии значения `user.provider` фиксированы:
`local`, `header-sso`, `oidc`, `saml` или `disabled`. Legacy значение
`sso` для reverse-proxy/header SSO не поддерживается.

Для provider `header` дополнительно обязателен `ADMIN_AUTH_TRUSTED_PROXY_CIDRS`.
Для direct `oidc`/`saml` trusted proxy CIDR не требуется, потому что idmMw сам
валидирует OIDC callback или SAML assertion.

## Настройка в Avanpost IDM

В документации Avanpost IDM 7.8 не описан отдельный универсальный экран
`REST webhook action`. Для idmMw используйте один из двух поддерживаемых
паттернов:

- Рекомендуемый для idmMw: в Avanpost IDM ресурс, событие или бизнес-процесс
  вызывает скрипт обращения к внешнему сервису, а скрипт отправляет
  `POST /webhooks/avanpost`.
- Native connector pattern Avanpost: коннектор реализуется как библиотека
  Avanpost и настраивается через `Интеграции -> Сервисы коннекторов` и
  `Интеграции -> Целевые системы`. Этот путь нужен, если idmMw заменяется
  native-коннектором Avanpost, а не вызывается как внешний middleware.

Текущая реализация idmMw не является native Avanpost
`IProvisioningConnector` assembly. Она реализует HTTP middleware contract для
скриптов, бизнес-процессов и обработчиков событий Avanpost IDM.

Быстрая карта экранов, которые должен пройти администратор IDM:

| Экран Avanpost IDM                                              | Что настраивается для idmMw                                                                                 | Обязательно       |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------- |
| `Интеграции -> Целевые системы`                                 | Ресурс управляемой системы, профиль, права, периоды недоступности и очередь запросов ресурса.               | Да                |
| `Интеграции -> Целевые системы -> <ресурс> -> Добавить профиль` | Шаблон учётной записи и атрибуты, которые попадут в `payload.data`.                                         | Да                |
| `Настройка процессов -> Скрипты`                                | Функция обращения к внешнему сервису, которая отправляет `POST /webhooks/avanpost`.                         | Да                |
| `Настройка процессов -> Бизнес-процессы`                        | Маршрут заявки или операции, где сервисный блок вызывает скрипт обращения к idmMw.                          | Да                |
| `Обработка событий`                                             | Handler, который запускает БП или документ по событию IDM: создание, изменение, блокировка или удаление УЗ. | Если event-driven |
| `Интеграции -> Сервисы коннекторов`                             | Native Avanpost connector service. Для текущего HTTP middleware flow не является основным путём настройки.  | Нет               |

Минимальная рабочая цепочка:

```text
Целевая система / профиль
  -> Скрипт POST /webhooks/avanpost
  -> Бизнес-процесс с блоком обращения к сервису
  -> Обработчик события или тип заявки
  -> Журнал событий / очередь ресурса / logs idmMw
```

Контрольные значения, которые должны совпасть между IDM и idmMw:

| Значение                  | Где задаётся                         | Где используется в webhook                                         |
| ------------------------- | ------------------------------------ | ------------------------------------------------------------------ |
| `TargetSystem.name`       | idmMw Admin UI/API                   | `targetSystem`                                                     |
| ID заявки или процесса    | Avanpost IDM                         | Часть `eventId`, например `request-123:zabbix-prod`                |
| Операция provisioning     | Скрипт, БП или handler Avanpost IDM  | `operation`, например `user.create`, `user.disable`, `user.delete` |
| Логин, email, ФИО, группы | Профиль ресурса, заявка или HR model | `payload.data`                                                     |
| Секреты целевой системы   | Только `TargetSystem.config` в idmMw | В webhook не передаются                                            |

### 1. Интеграции -> Целевые системы

В Avanpost IDM перейдите в раздел:

```text
Интеграции -> Целевые системы
```

В этом разделе создаются ресурсы, каталоги ресурсов, профили, периоды
недоступности, почтовые уведомления и фильтры событий аудита. Для idmMw ресурс
нужен как IDM-модель управляемой системы и источник контекста для заявок,
ролей, учётных записей и событий.

Создайте ресурс:

1. В разделе `Целевые системы` нажмите кнопку добавления.
2. Выберите `Ресурс`.
3. Укажите человекочитаемое название ресурса, например `Zabbix Production`.
4. Сохраните ресурс.

На вкладке `Атрибуты ресурса` заполните блоки так:

| Атрибут Avanpost IDM     | Как заполнять для idmMw                                                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `Каталог`                | Каталог в иерархии IDM. На routing idmMw не влияет.                                                                               |
| `Название`               | Человекочитаемое имя ресурса в IDM. Рекомендуется держать рядом с `TargetSystem.name`, например `zabbix-prod` или `Zabbix prod`.  |
| `Библиотека коннекторов` | Для native connector flow выберите библиотеку Avanpost connector. Для idmMw webhook flow это поле не хранит настройки idmMw.      |
| `Строка подключения`     | Для native connector flow хранит connection string Avanpost connector. Для idmMw не переносите сюда API keys/TLS целевой системы. |
| `Ресурс включен`         | Должен быть включён, если заявки и события IDM должны использовать ресурс.                                                        |

Настройки подключения к фактической системе, например `baseUrl`, `apiToken`,
`tls` и `retryPolicy`, хранятся в `TargetSystem.config` в idmMw. Не дублируйте
эти секреты в Avanpost IDM, если выбран idmMw webhook flow.

Проверьте связанные вкладки ресурса:

| Вкладка / блок Avanpost IDM | Что проверить для idmMw                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `Свойства`                  | Дополнительные атрибуты ресурса, если они нужны для заявок, политик или скриптов. В webhook передавайте их только как business metadata.    |
| `Права`                     | Глобальные и объектные права, которые Avanpost IDM использует в ролях и заявках. Значения мапятся в `payload.data.groups` или attributes.   |
| `Периоды недоступности`     | Окна, когда IDM считает ресурс недоступным. Если они используются, не запускайте provisioning в эти окна или явно обрабатывайте паузу в БП. |
| `Учётные записи`            | Список УЗ ресурса после загрузки данных в IDM. Для live-проверки целевой системы используйте idmMw `/idm/:targetSystem/*`.                  |
| `Очередь`                   | Очередь запросов к ресурсу в IDM. Для idmMw дополнительно проверяйте structured logs, `/metrics` и DLQ в Admin UI.                          |

Настройте профили ресурса в том же разделе:

```text
Интеграции -> Целевые системы -> <ресурс> -> Добавить профиль
```

Для `Общий профиль` используйте кнопку добавления в разделе `Целевые системы` и
выберите `Общий профиль`. Для профиля конкретного ресурса выберите действие
`Добавить профиль` в строке ресурса. На профиле заполните:

| Блок профиля Avanpost IDM      | Что важно для idmMw                                                                                                           |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `Название`                     | Человекочитаемое имя профиля.                                                                                                 |
| `Шаблон учетных записей`       | Правила имени УЗ и атрибутов. Эти значения должны попасть в `payload.data.username`, `email`, `attributes`.                   |
| `Зависимости учетных записей`  | Используйте, если УЗ в одной системе зависит от УЗ в другой. Для idmMw это обычно несколько webhook с разными `targetSystem`. |
| Тип создаваемой учётной записи | Используйте как metadata или как признак для выбора `operation`, если это нужно в БП.                                         |

Правило routing остаётся на стороне idmMw:

```text
Avanpost resource/profile context -> webhook.targetSystem = TargetSystem.name
```

Например, ресурс IDM `Zabbix Production` должен отправлять
`"targetSystem": "zabbix-prod"`, если в idmMw создан
`TargetSystem.name=zabbix-prod`.

### 2. Интеграции -> Сервисы коннекторов

Раздел:

```text
Интеграции -> Сервисы коннекторов
```

используется Avanpost IDM для native connector libraries и удалённых сервисов
коннекторов. В документации Avanpost connector - это библиотека, исполняемая
локально на сервере IDM или на удалённом сервисе коннекторов.

Для idmMw webhook flow этот раздел обычно не нужен: idmMw уже является внешним
middleware и сам маршрутизирует события в целевые системы. Используйте этот
раздел только если в вашей инсталляции требуется native-коннектор Avanpost,
который будет вызывать idmMw или заменять его.

Если native connector flow всё же выбран, настройте:

1. `Интеграции -> Сервисы коннекторов`.
2. При необходимости создайте пул сервисов коннекторов.
3. Добавьте сервис коннекторов без пула или через действие `Добавить сервис` в
   строке пула.
4. В форме сервиса заполните:

| Атрибут сервиса Avanpost IDM | Значение                                                                                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `Наименование`               | Произвольное имя сервиса.                                                                                      |
| `Режим подключения`          | `прямой`, если IDM подключается к сервису коннекторов; `обратный`, если сервис коннекторов подключается к IDM. |
| `Адрес сервиса`              | URL сервиса коннекторов. Это не URL `POST /webhooks/avanpost`, если idmMw используется как внешний middleware. |
| Вкладка `Сертификат`         | Сгенерируйте или импортируйте сертификат сервиса коннекторов, если используется удалённый connector service.   |

### 3. Настройка процессов -> Скрипты

Для рекомендуемого idmMw flow создайте скрипт, который формирует JSON body и
выполняет HTTP POST в idmMw. В официальных блоках бизнес-процесса поле
`Функция обращения к сервису` выбирает скрипт из:

```text
Настройка процессов -> Скрипты
```

Минимальные параметры HTTP-вызова:

```text
Method: POST
URL: https://<idmmw-host>:3010/webhooks/avanpost
Content-Type: application/json
Timeout: 30s или меньше, по эксплуатационному стандарту
Retry in IDM: выключить или ограничить, если retry/DLQ обрабатывает idmMw
```

Обязательные headers:

```text
Content-Type: application/json
```

Опциональные headers добавляются только если перед idmMw стоит reverse proxy,
gateway или mTLS termination, например:

```text
Authorization: Bearer <gateway-token>
X-Request-Source: avanpost-idm
```

Admin UI auth к этому endpoint не применяется. Не передавайте admin session или
`X-CSRF-Token` из idmMw в IDM webhook.

#### Пример реального скрипта Avanpost IDM

Пример для скрипта из `Настройка процессов -> Скрипты`, который выбирается в
поле `Функция обращения к сервису` у блока
`Синхронное обращение к сервису`.

Важные ограничения для IronPython в Avanpost IDM:

- не добавляйте пробелы перед строками `import`;
- не используйте `ServicePointManager`, если он недоступен в окружении IDM;
- если `GetResponse()` уходит в timeout и в логах idmMw нет входящего запроса,
  запрос не дошёл до idmMw: проверяйте DNS/route/firewall из процесса IDM;
- имя `idmmw.` с точкой на конце не используйте, корректный service DNS:
  `idmmw`.

```python
import json
import System
from System.Net import HttpWebRequest
from System.Text import Encoding
from System.IO import StreamReader

url = "http://idmmw:3010/webhooks/avanpost"

payload = {
    "eventId": "avanpost-cmdb-test-" + str(System.Guid.NewGuid()),
    "operation": "system.test",
    "targetSystem": "CMDB",
    "payload": {
        "data": {}
    }
}

body = json.dumps(payload)
data = Encoding.UTF8.GetBytes(body)

request = HttpWebRequest.Create(url)
request.Method = "POST"
request.ContentType = "application/json"
request.Timeout = 30000
request.ReadWriteTimeout = 30000
request.ContentLength = data.Length

stream = request.GetRequestStream()
stream.Write(data, 0, data.Length)
stream.Close()

response = request.GetResponse()
reader = StreamReader(response.GetResponseStream())
result = reader.ReadToEnd()

reader.Close()
response.Close()

Logger.LogDebug("idmMw response: " + result)

result
```

### 4. Настройка процессов -> Бизнес-процессы

Раздел:

```text
Настройка процессов -> Бизнес-процессы
```

используется, если webhook должен выполняться как часть заявки, согласования или
другого маршрута. В редакторе БП добавьте блоки и связи через механизм
Drag-and-Drop.

Типовой маршрут для write operation:

```text
Стартовый блок
  -> Присвоить
  -> Синхронное обращение к сервису
  -> Если
  -> Завершение БП
```

Настройте блоки:

| Блок БП Avanpost IDM              | Как использовать с idmMw                                                                                                    |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `Стартовый блок`                  | Начало процесса. Получает контекст заявки, роли, пользователя или события.                                                  |
| `Присвоить`                       | Подготовьте переменные `eventId`, `targetSystem`, `operation` и JSON body.                                                  |
| `Синхронное обращение к сервису`  | Выберите `Функция обращения к сервису` из `Настройка процессов -> Скрипты`. Результат сохраните в выходной параметр `Data`. |
| `Асинхронное обращение к сервису` | Используйте только если в IDM нужен отложенный ответ. Настройте `Result`, `Интервал проверки выполнения задачи` и handler.  |
| `Если` или `Выбор`                | Разберите HTTP/status/result и направьте процесс в success/error branch.                                                    |
| `Завершение БП`                   | Завершите процесс с понятным статусом для заявки или мониторинга.                                                           |

Для `Синхронное обращение к сервису` заполните:

| Параметр блока                 | Значение для idmMw                                                                                          |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Входной `NameSection (String)` | Служебный идентификатор блока, оставьте по правилам IDM.                                                    |
| Выходной `Data (String)`       | Переменная, куда сохраняется результат вызова idmMw.                                                        |
| `Функция обращения к сервису`  | Скрипт строковой операции из `Настройка процессов -> Скрипты`, который выполняет `POST /webhooks/avanpost`. |

Для `Асинхронное обращение к сервису` заполните:

| Параметр блока                        | Значение для idmMw                                                                         |
| ------------------------------------- | ------------------------------------------------------------------------------------------ |
| Выходной `Result (String)`            | Переменная для результата обработки ответа сервиса.                                        |
| `Имя точки маршрута`                  | Точка маршрута выбранного этапа БП.                                                        |
| `Ограничение длительности этапа`      | SLA ожидания, после которого процесс выйдет по событию `Таймаут`.                          |
| `Интервал проверки выполнения задачи` | Интервал проверки функции обработки ответа.                                                |
| `Функция обращения к сервису`         | Скрипт, который отправляет webhook в idmMw.                                                |
| `Функция обработки ответа сервиса`    | Скрипт логической операции, который проверяет ответ idmMw и решает, завершать ли ожидание. |

Если одно бизнес-событие должно уйти в несколько целевых систем, добавьте
несколько сервисных блоков или несколько веток процесса. Endpoint остаётся тем
же, но `targetSystem` и `eventId` должны отличаться:

```text
request-123:zabbix-prod  -> targetSystem=zabbix-prod
request-123:portal-hr    -> targetSystem=portal-hr
```

### 5. Обработка событий

Раздел:

```text
Обработка событий
```

используется, если idmMw должен вызываться реакцией на системное событие IDM.
На вкладке `Список` создайте обработчик событий и заполните карточку:

| Поле обработчика Avanpost IDM      | Как заполнять для idmMw                                                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `Название обработчика`             | Человекочитаемое имя, например `Send account changes to idmMw`.                                                    |
| `Описание обработчика`             | Что отправляется в idmMw и для каких ресурсов.                                                                     |
| `Название события`                 | Выберите событие IDM, например создание, изменение, блокировка, включение, отключение или удаление учётной записи. |
| `Тип обработки события`            | `Создание документа` для заявки или `Создание процесса без документа` для фоновой реакции без заявки.              |
| `Скрипт обработки`                 | Скрипт, который решает, запускать ли обработку, и формирует контекст процесса или документа.                       |
| `Схема бизнес-процесса`            | Схема БП, где сервисный блок вызывает idmMw webhook.                                                               |
| `Приоритет`                        | Число приоритета. Используйте явный порядок, если несколько обработчиков реагируют на одно событие.                |
| `Не сохранять пропущенные события` | Включайте только если пропущенные события не нужны в журнале диагностики.                                          |
| `Эксклюзивная обработка`           | Включайте, если успешная обработка этим handler должна остановить следующие handler того же события.               |

После создания включите обработчик в карточке или переключателем на вкладке
`Список`. Для диагностики используйте вкладку `Журнал`: там проверяются статус,
объект события, ссылка на заявку/процесс и логи выполнения обработчика. При
ошибке в IDM можно перезапустить обработку события из журнала; при ошибке в
целевой системе idmMw может положить write-событие в DLQ.

### Mapping полей IDM в webhook body

Настройте JSON body в IDM так, чтобы каждое событие формировало следующие поля:

| Поле webhook       | Источник в IDM                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------- |
| `eventId`          | Уникальный ID заявки/процесса/операции + `targetSystem`, например `request-123:zabbix-prod`   |
| `operation`        | Код операции IDM, например `user.create`, `user.update`, `group.addMember`, `system.test`     |
| `targetSystem`     | Строка, равная `TargetSystem.name` в idmMw                                                    |
| `payload.data`     | Изменяемые атрибуты пользователя/группы: username, email, groups, password, attributes и т.п. |
| `payload.params`   | Идентификаторы и фильтры для read/test операций: `id`, `filter`, `limit`, `groupId`, `userId` |
| `payload.metadata` | Опциональный контекст: requestId, initiator, approvalId, sourceProcess                        |

Минимальный шаблон body для write operation:

```json
{
  "eventId": "{{requestId}}:zabbix-prod",
  "operation": "user.create",
  "targetSystem": "zabbix-prod",
  "payload": {
    "data": {
      "username": "{{user.login}}",
      "email": "{{user.email}}",
      "firstName": "{{user.firstName}}",
      "lastName": "{{user.lastName}}",
      "groups": ["monitoring-users"]
    },
    "metadata": {
      "requestId": "{{requestId}}",
      "source": "avanpost-idm"
    }
  }
}
```

Минимальный шаблон body для read operation через webhook:

```json
{
  "eventId": "{{requestId}}:zabbix-prod:read",
  "operation": "user.get",
  "targetSystem": "zabbix-prod",
  "payload": {
    "params": {
      "id": "{{user.externalId}}"
    }
  }
}
```

Основные правила mapping:

- `targetSystem = TargetSystem.name` в idmMw.
- `eventId = бизнес-событие + targetSystem`.
- Для одного бизнес-события и нескольких целевых систем используйте разные
  `eventId`, например `idm-1001:zabbix-prod` и `idm-1001:portal-hr`.
- `operation` должен быть одним из поддерживаемых IDM operations.
- Данные изменения передавайте в `payload.data`.
- Query/path-like параметры read operations передавайте в `payload.params`, если
  используете прямой webhook read call. IDM-facing facade `/idm/*` заполняет
  `params` автоматически из route/query параметров.
- Не передавайте параметры подключения к целевой системе из IDM. URL, API keys,
  TLS и retryPolicy хранятся в `TargetSystem.config` в idmMw.

Поддерживаемые operations:

```text
user.create, user.update, user.delete, user.get, user.search,
user.enable, user.disable, user.lock, user.unlock, user.changePassword,
user.resolve, user.addAttributes, user.removeAttributes,
group.create, group.update, group.delete, group.get, group.search,
group.addMember, group.removeMember,
system.test, schema.get, sync.full, sync.incremental
```

## Payload examples

Write operation:

```json
{
  "eventId": "idm-1001:zabbix-prod",
  "operation": "user.create",
  "targetSystem": "zabbix-prod",
  "payload": {
    "data": {
      "username": "ivanov",
      "email": "ivanov@example.local",
      "firstName": "Ivan",
      "lastName": "Ivanov",
      "groups": ["monitoring-users"]
    }
  }
}
```

Read operation through webhook:

```json
{
  "eventId": "idm-read-1001:zabbix-prod",
  "operation": "user.get",
  "targetSystem": "zabbix-prod",
  "payload": {
    "params": {
      "id": "user-1001"
    }
  }
}
```

Read operation through IDM facade:

```bash
curl -s http://localhost:3010/idm/zabbix-prod/users/user-1001 | jq .
curl -s "http://localhost:3010/idm/zabbix-prod/users?filter=ivanov&limit=10" | jq .
curl -s http://localhost:3010/idm/zabbix-prod/schema | jq .
curl -s -X POST http://localhost:3010/idm/zabbix-prod/sync \
  -H "Content-Type: application/json" \
  -d '{"mode":"incremental"}' | jq .
```

Passwork user create:

```json
{
  "eventId": "idm-1001:passwork-prod",
  "operation": "user.create",
  "targetSystem": "passwork-prod",
  "payload": {
    "data": {
      "username": "ivanov",
      "email": "ivanov@example.local",
      "name": "Ivan Ivanov",
      "roleId": "user-role-id"
    }
  }
}
```

Passwork user search/resolve uses `payload.params`:

```json
{
  "eventId": "idm-read-1001:passwork-prod",
  "operation": "user.search",
  "targetSystem": "passwork-prod",
  "payload": {
    "params": {
      "filter": "ivanov",
      "limit": 10
    }
  }
}
```

Passwork group membership:

```json
{
  "eventId": "idm-1001:passwork-prod:add-group",
  "operation": "group.addMember",
  "targetSystem": "passwork-prod",
  "payload": {
    "params": {
      "groupId": "passwork-group-id",
      "userId": "passwork-user-id"
    }
  }
}
```

Passwork supported operations in v1 are user/group lifecycle, block/unblock,
`schema.get` and `sync.full`. `user.changePassword`, custom user attributes and
`sync.incremental` are reported as unsupported. Password item, vault, folder and
decrypted secret operations are intentionally out of scope for this connector.

Response semantics:

| Тип операции                                                       | Поведение                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Write (`user.create`, `group.addMember`, ...)                      | Обычно возвращает `received=true`, `processed=true`, без `data`. При сбое после retry событие попадает в DLQ. ConsultantPlus password reset/create может вернуть только safe metadata без пароля: `passwordKnown=false`, `passwordDelivery=email`, `managedLogin`, `email`. |
| Read/test/sync (`user.get`, `system.test`, `schema.get`, `sync.*`) | Возвращает `received=true`, `processed=true`, `data` с ответом целевой системы. При ошибке возвращает HTTP error без DLQ.                                                                                                                                                   |
| Duplicate `eventId`                                                | Возвращает `received=true`, `processed=false`; вызов целевой системы не выполняется.                                                                                                                                                                                        |

## Проверка настройки

Администраторский checklist:

1. Создать `TargetSystem` в idmMw Admin UI/API.
2. В Avanpost IDM создать ресурс в `Интеграции -> Целевые системы`, проверить
   `Атрибуты ресурса`, профили, права и периоды недоступности.
3. Проверить, что система включена в idmMw и видна в `GET /idm/target-systems`.
4. Проверить связь через `GET /idm/<targetSystem>/test`.
5. В `Настройка процессов -> Скрипты` подготовить функцию обращения к сервису,
   которая отправляет `POST /webhooks/avanpost`.
6. В `Настройка процессов -> Бизнес-процессы` добавить блок
   `Синхронное обращение к сервису` или `Асинхронное обращение к сервису`.
7. Если используется event-driven запуск, создать и включить handler в
   `Обработка событий`, затем проверить вкладку `Журнал`.
8. Отправить тестовое write-событие из IDM или через Mock IDM.
9. Проверить HTTP response, structured logs, `/metrics`, вкладку `Очередь` в
   ресурсе IDM и DLQ в idmMw Admin UI.
10. Для production включить HTTPS/mTLS или gateway controls по политике
    эксплуатации.

Проверить каталог систем, видимый для IDM:

```bash
curl -s http://localhost:3010/idm/target-systems | jq .
curl -s http://localhost:3010/idm/target-systems/zabbix-prod | jq .
```

Каталог содержит только enabled `TargetSystem`, доступные через
`ConnectorRegistry`. Ответ не возвращает `config`, токены, пароли и другие
секреты.

Проверить связь с конкретной системой:

```bash
curl -s http://localhost:3010/idm/zabbix-prod/test | jq .
curl -s -X POST http://localhost:3010/admin/target-systems/<id>/test | jq .
```

Проверить webhook через Mock IDM в dev/test:

```bash
curl -X POST http://localhost:3010/mock-idm/scenario/user-create
curl -X POST http://localhost:3010/mock-idm/scenario/user-update
curl -X POST http://localhost:3010/mock-idm/scenario/user-delete
curl -X POST http://localhost:3010/mock-idm/scenario/duplicate
curl -X POST http://localhost:3010/mock-idm/scenario/fail
```

Для точного payload используйте:

```bash
curl -X POST http://localhost:3010/mock-idm/send-event \
  -H "Content-Type: application/json" \
  -d '{
    "eventId": "manual-1001:fake",
    "operation": "user.create",
    "targetSystem": "fake",
    "payload": { "data": { "username": "manual-user" } }
  }'
```

Проверить production-like webhook напрямую без Mock IDM:

```bash
curl -X POST https://<idmmw-host>:3010/webhooks/avanpost \
  -H "Content-Type: application/json" \
  -d '{
    "eventId": "manual-1001:zabbix-prod",
    "operation": "user.create",
    "targetSystem": "zabbix-prod",
    "payload": {
      "data": {
        "username": "manual-user",
        "email": "manual-user@example.local"
      }
    }
  }'
```

Проверить сетевую доступность idmMw с Windows-хоста или из окружения, где
запускается Avanpost IDM:

```powershell
$body = @{
    eventId = "avanpost-cmdb-test-ps-002"
    operation = "system.test"
    targetSystem = "CMDB"
    payload = @{
        data = @{}
    }
} | ConvertTo-Json -Depth 5

Invoke-WebRequest `
    -Uri "http://idmmw:3010/webhooks/avanpost" `
    -Method POST `
    -ContentType "application/json" `
    -Body $body `
    -TimeoutSec 60 `
    -UseBasicParsing
```

Если PowerShell проверка возвращает HTTP `201`, а скрипт IDM зависает на
`GetResponse()` и в idmMw нет логов входящего запроса, сравните network
namespace и DNS-резолвинг: ручная проверка должна выполняться из того же
окружения, где работает процесс Avanpost IDM.

Ожидаемый успешный ответ для write operation:

```json
{
  "received": true,
  "processed": true
}
```

## TLS and auth

Inbound TLS включается для общего HTTP listener:

```env
HTTP_TLS_ENABLED=true
HTTP_TLS_CERT_PATH=/etc/idmmw/tls/server.crt
HTTP_TLS_KEY_PATH=/etc/idmmw/tls/server.key
HTTP_TLS_CA_PATH=/etc/idmmw/tls/client-ca.crt
HTTP_TLS_REJECT_UNAUTHORIZED=true
```

После включения TLS IDM должен вызывать `https://<idmmw-host>:3010`.

Важно:

- `ADMIN_AUTH_ENABLED` защищает `/admin/*` и Admin UI session endpoints.
- Admin auth не применяется к `/webhooks/avanpost`, `/idm/*`, `/health` и
  `/metrics`.
- Для `/webhooks/avanpost` и `/idm/*` включайте
  `INTEGRATION_AUTH_ENABLED=true`: IDM должен передавать
  `X-IDMMW-Timestamp` и `X-IDMMW-Signature`, где signature считается HMAC-SHA256
  от timestamp, HTTP method, path и SHA-256 body. `/metrics` закрывается тем же
  контрактом при `METRICS_PUBLIC_ENABLED=false`.
- TLS для исходящих соединений к целевым системам задаётся в
  `TargetSystem.config.tls`.

Полный security runbook:
[SECURITY_TLS_ENCRYPTION.md](SECURITY_TLS_ENCRYPTION.md).

## Troubleshooting

| Симптом                                                    | Возможная причина                                                                                     | Проверка и действие                                                                                                                                        |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `operation must be one of...` или HTTP 400                 | IDM отправил неизвестный `operation`                                                                  | Сверьте operation со списком выше и enum Avanpost IDM. Для Mock IDM используйте route name в формате operation kebab-case, например `user-create`.         |
| `Unsupported target system` или `Target system not found`  | `targetSystem` не совпадает с enabled `TargetSystem.name` или connector registry не содержит этот тип | Проверьте `GET /idm/target-systems`, `GET /admin/target-systems` и поле `enabled`.                                                                         |
| `received=true`, `processed=false`                         | Повторный `eventId`                                                                                   | Для нескольких целевых систем формируйте `eventId` как business event + target system.                                                                     |
| DLQ растёт                                                 | Целевая система недоступна, неверный config, timeout или connector error                              | Проверьте `/metrics`, Admin UI DLQ, structured logs и `POST /admin/target-systems/<id>/test`.                                                              |
| Read operation возвращает HTTP error                       | Read/test/sync не идут в DLQ и возвращают ошибку сразу                                                | Проверьте target system config и повторите `/idm/:targetSystem/test`.                                                                                      |
| IDM-скрипт зависает на `GetResponse()` и в idmMw нет логов | Запрос не дошёл до idmMw: неверный service DNS, порт, firewall или route из процесса IDM              | Выполните PowerShell/curl проверку из того же runtime/network namespace, где работает Avanpost IDM; используйте `http://idmmw:3010`, без точки после host. |
| TLS handshake error                                        | Неверные `HTTP_TLS_*` или `config.tls` certificates/serverName                                        | Проверьте paths, CA chain, `serverName`, `rejectUnauthorized` и используемый `https://` URL.                                                               |
