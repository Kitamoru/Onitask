# Ревью миграции 180 (регресс-гард против PUBLIC-EXECUTE в схеме public)

**Дата:** 2026-12-19
**Миграция:** supabase/migrations/180_regression_guard_public_function_execute.sql (193 строки, HEAD a9c58d6)
**БД:** Production Supabase, ref atarmvtzvlwhkheeabeb, PostgreSQL 17.6 (server_version_num=170006), current_user = postgres (не суперпользователь)
**Вердикт:** **FAIL** — миграцию в текущем виде применять нельзя: её собственный контрольный блок всегда бросает RAISE EXCEPTION и откатывает всю транзакцию. Механизм гарда при этом рабочий — после исправления двух строк проверки миграция проходит целиком (проверено прогоном).

Метки: **ФАКТ** — снято с боевой БД; **ВЫВОД** — оценка по коду; **ДОП.** — требует проверки в живом окружении.

---

## 1. Методика

Прод не менялся: только SELECT и транзакции с ROLLBACK. Ни миграция 180, ни запись 20261219190000 в supabase_migrations.schema_migrations не применялись (последняя запись в журнале — 20261219180000, ФАКТ).

1. Статическое ревью всего файла (plpgsql, безопасность, идемпотентность, порядок команд).
2. Прогон миграции **как есть** в одной транзакции: BEGIN; <файл миграции без COMMIT>; ROLLBACK; — снят точный текст ошибки; после отката проверено фактическое состояние (evt_left=0, probe_left=0, guardfn_left=0 — следов не осталось).
3. Прогон с исправленными проверками (замена двух паттернов) — миграция проходит без ошибок; тот же прогон дважды в одной транзакции — идемпотентность.
4. Матрица поведения гарда в откатываемой транзакции: обычная функция, авторский search_path, другая схема, GRANT после CREATE, CREATE OR REPLACE, DDL внутри DO-блока, аргумент типа extensions.vector, аргумент с DEFAULT.
5. Инвентаризация БД (только чтение): event trigger'ы, ACL всех 112 функций public, владельцы, роли и членства, расширения, RLS-политики, журнал миграций, вызывающие task_full_id / send_alert_immediate.
6. Репозиторий: соглашения миграций (BEGIN/COMMIT/NOTIFY), клиенты Supabase в приложении, все .rpc()-вызовы.

Атомарность многооператорных запросов к Management API проверена заранее: BEGIN; SELECT pg_advisory_xact_lock(...); SELECT ... FROM pg_locks WHERE pid = pg_backend_pid(); ROLLBACK; вернул same_backend_xact_locks = 1 — запрос выполняется в одной сессии и в одной транзакции, откат полный.

---

## 2. Находки

| # | Severity | Находка | Точка входа | Предлагаемое исправление |
|---|---|---|---|---|
| F1 | **BLOCKER** | Контрольная проверка (b) ложно считает PUBLIC-EXECUTE: паттерн LIKE '%=X/%' матчит и владельческую запись postgres=X/postgres | supabase/migrations/180_regression_guard_public_function_execute.sql:153 (RAISE на :154) | Определять публичный грант по структуре ACL: NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') |
| F2 | **BLOCKER** | Контрольная проверка (c) — тот же дефект: даже после исправления (b) миграция падает | supabase/migrations/180_regression_guard_public_function_execute.sql:178 (RAISE на :179) | То же исправление паттерна; наличие anon/authenticated проверять через has_function_privilege, а не по тексту ACL |
| F3 | **MAJOR** | CREATE OR REPLACE FUNCTION отнимает EXECUTE у anon/authenticated у **уже существующей** функции — тихо, миграция при этом «успешна» | supabase/migrations/180_regression_guard_public_function_execute.sql:102-105 (фильтр command_tag на :79) | Развести ветки по d.command_tag: отзывать у anon/authenticated только при CREATE FUNCTION; для CREATE OR REPLACE FUNCTION — только REVOKE FROM PUBLIC + GRANT TO service_role |
| F4 | **MAJOR** | Fail-open: EXCEPTION WHEN others → RAISE NOTICE проглатывает ошибку, функция остаётся с PUBLIC-EXECUTE; единый блок означает, что ошибка ALTER FUNCTION отменяет и REVOKE | supabase/migrations/180_regression_guard_public_function_execute.sql:95-109 | REVOKE выполнять первым и в отдельном EXCEPTION-обработчике; ошибку не терять в NOTICE (запись в аудит-таблицу / явный флаг); явно пропускать функции, не принадлежащие postgres |
| F5 | MINOR | LIKE 'public.%': в LIKE точка — любой символ, под гард попадёт любая схема, чьё имя начинается с public | supabase/migrations/180_regression_guard_public_function_execute.sql:80 | Заменить на d.object_identity ~ '^public[.]' |
| F6 | MINOR | Шаблон search_path гарда не содержит onitask_private — новая функция в public не сможет вызвать приватную функцию без полной квалификации | supabase/migrations/180_regression_guard_public_function_execute.sql:96 | Либо добавить onitask_private в путь, либо зафиксировать в комментарии миграции требование квалифицировать вызовы |
| F7 | INFO | Если будущее CREATE EXTENSION развернёт объекты в public, гард отнимет у них EXECUTE у PUBLIC | supabase/migrations/180_regression_guard_public_function_execute.sql:76-81 | Исключать объекты, принадлежащие расширениям (pg_depend / pg_extension) |
| F8 | INFO | Порядок срабатывания event trigger'ов: PostgreSQL обрабатывает несколько триггеров на одном событии по алфавиту имён | supabase/migrations/180_regression_guard_public_function_execute.sql:122-125 | Конфликта нет; перезагрузка схемы PostgREST (pgrst_ddl_watch) сработает после гарда |
| F9 | INFO | Проверка (c) создаёт probe-функцию внутри DO-блока | supabase/migrations/180_regression_guard_public_function_execute.sql:160-161 | Корректно: event trigger срабатывает и на DDL внутри DO (проверено) |
| F10 | INFO | Идемпотентность | supabase/migrations/180_regression_guard_public_function_execute.sql:64, :122, :185 | Подтверждена: двойной прогон в одной транзакции — без ошибок |
| F11 | INFO | SQL injection / разбор сигнатуры | supabase/migrations/180_regression_guard_public_function_execute.sql:86, :95-106 | Риска нет: object_identity формирует сервер, format('%s') подставляет только идентификатор; to_regprocedure корректно разобрал public.f(extensions.vector) и public.f(int, text DEFAULT ...) |
| F12 | INFO | SECURITY DEFINER + SET search_path = '' в гарде | supabase/migrations/180_regression_guard_public_function_execute.sql:67-68 | Корректно: внутри только pg_catalog-функции (pg_catalog ищется неявно и при пустом пути); доступ извне закрыт (:116) |

---

## 3. Находки подробно

### F1 (BLOCKER) — контрольная проверка (b) никогда не пройдёт

**ФАКТ.** Миграция 180 в текущем виде прогнана на боевой БД как есть (BEGIN; <файл без COMMIT>; ROLLBACK;):

~~~
ERROR:  P0001: migration 180: guard function must not be executable by PUBLIC/anon/authenticated (acl={postgres=X/postgres})
CONTEXT:  PL/pgSQL function inline_code_block line 24 at RAISE
~~~

Транзакция откатилась, следов не осталось (evt_left=0, probe_left=0, guardfn_left=0).

**Причина (ФАКТ).** CREATE OR REPLACE FUNCTION onitask_private.guard_public_function_execute() создаётся с дефолтным ACL (=X/postgres — PUBLIC-EXECUTE), а REVOKE EXECUTE ON FUNCTION ... FROM PUBLIC, anon, authenticated (строка 116) оставляет proacl = {postgres=X/postgres}. Проверка (b) на строке 153 ищет публичный грант шаблоном v_acl LIKE '%=X/%', но этот шаблон матчит и **владельческую** запись postgres=X/postgres (подстрока =X/ внутри =X/postgres). Отсюда ложное срабатывание.

**ВЫВОД.** Миграция в текущем виде неприменима: любой её прогон обрывается на контрольном блоке, гард в БД не попадает. Попытка «применить вручную, пропустив контрольный блок» обходит единственный механизм самопроверки миграции.

**Исправление (точка входа …:153).** Определять публичный грант по структуре ACL, а не по подстроке:

~~~
IF v_acl IS NULL
   OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a
               WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')
   OR v_acl LIKE '%anon=%' OR v_acl LIKE '%authenticated=%' THEN
~~~

Либо, если оставаться на тексте ACL, — проверять пустой грантор (PUBLIC) явно: подстрока «=X/» в начале записи или после «{»/«,», то есть v_acl ~ '(^|[,{])=X/'.

### F2 (BLOCKER) — проверка (c) имеет тот же дефект

**ФАКТ.** После исправления только проверки (b) прогон миграции падает на проверке (c):

~~~
ERROR:  P0001: migration 180: guard did not revoke PUBLIC EXECUTE from the probe function (acl={postgres=X/postgres,service_role=X/postgres})
CONTEXT:  PL/pgSQL function inline_code_block line 49 at RAISE
~~~

Обе проверки страдают от одного и того же неверного шаблона '=X/' (строки 153 и 178).

**ФАКТ.** После исправления **обоих** паттернов миграция проходит целиком, без ошибок (в откатываемой транзакции). Других препятствий к применению в самой миграции нет — дефект локализован в двух строках.

**Исправление (точка входа …:178).** То же, что в F1; публичный грант проверять через aclexplode (grantee = 0), а наличие anon/authenticated — через has_function_privilege.

### F3 (MAJOR) — CREATE OR REPLACE тихо снимает EXECUTE у authenticated у существующей функции

**ФАКТ (прогон в откатываемой транзакции).**

| Сценарий | proacl после | has_function_privilege('authenticated', …, 'EXECUTE') |
|---|---|---|
| CREATE FUNCTION public.p180_plain() → GRANT … TO authenticated | {postgres=X/postgres,service_role=X/postgres,authenticated=X/postgres} | **true** (гард отработал до GRANT — порядок «гард, потом GRANT» работает, как заявлено в шапке миграции) |
| затем CREATE OR REPLACE FUNCTION public.p180_plain() | {postgres=X/postgres,service_role=X/postgres} | **false** |
| CREATE FUNCTION public.p180_keep() → GRANT … TO authenticated → CREATE OR REPLACE | {postgres=X/postgres,service_role=X/postgres} | **false** |

Гард на CREATE OR REPLACE повторно выполняет REVOKE EXECUTE … FROM PUBLIC, anon, authenticated (строки 102-105) для функции, которая уже существовала и у которой эти привилегии были выданы осознанно. Миграция при этом завершается успешно — отзыв права не диагностируется.

**ФАКТ — что это ломает.** Сейчас в public EXECUTE у authenticated есть ровно у трёх функций (ФАКТ, чтение proacl):

| Функция | Почему нужен authenticated |
|---|---|
| public.task_full_id(uuid) | её вызывают 9 триггерных функций на tasks (ФАКТ: merge_subtask_on_done, notify_task_assignment, notify_task_done, notify_task_review, notify_task_started, persist_result_on_done, trigger_escalation_alert, trigger_resolution_notify — все prosecdef = false, т.е. выполняются под ролью вызывающего) |
| public.send_alert_immediate(uuid,text,uuid,text) | её вызывает триггер notify_handoff_chain (ФАКТ) |
| public.get_task_feed(uuid,…) | оставлена в 179 «на всякий случай» (роут src/app/api/tasks/[id]/comments/route.ts:75) |

**ВЫВОД.** Любая будущая миграция с CREATE OR REPLACE FUNCTION public.task_full_id(...) (штатная правка такой функции) молча отнимет EXECUTE у authenticated → триггеры на tasks под ролью authenticated (RLS-политики members_can_insert_tasks / members_can_update_own_tasks) начнут падать с 42501 → запись задач ломается. Признак — тишина: миграция зелёная, прод падает позже. Это ровно тот класс «регресса без ошибки», ради которого миграция и задумана.

**Исправление (точка входа …:79 и …:102-105).** Развести ветки по d.command_tag (значение уже доступно в цикле):

~~~
-- command_tag = 'CREATE FUNCTION'            → функция новая: полный набор
-- command_tag = 'CREATE OR REPLACE FUNCTION' → функция уже существовала:
--   REVOKE EXECUTE … FROM PUBLIC  +  GRANT … TO service_role,
--   но anon/authenticated не трогать (их выдаёт автор миграции явно)
~~~

Альтернатива (хуже): оставить как есть, но тогда требование «после CREATE OR REPLACE обязателен повторный GRANT … TO authenticated» надо вынести в шапку миграции и в чек-лист ревью — сейчас этого нет.

### F4 (MAJOR) — тихий fail-open и потеря отзыва при ошибке ALTER

**ФАКТ (состав ролей).** В БД postgres — член anon, authenticated, authenticator, service_role, supabase_privileged_role и нескольких pg_*, но **не член supabase_admin** (pg_auth_members, ФАКТ). Все 112 функций public принадлежат postgres (ФАКТ).

**ВЫВОД.** ALTER FUNCTION и REVOKE требуют владения функцией (или членства во владельческой роли). Гард — SECURITY DEFINER от имени postgres. Если функцию в public создаст не postgres (например, supabase_admin через SQL Editor или CI), гард не сможет её ни закрыть, ни перенастроить.

**ВЫВОД (2).** Всё внутри одного BEGIN … EXCEPTION WHEN others (строки 83-109): ошибка ALTER FUNCTION … SET search_path (например, недостаточно прав) прерывает весь блок — REVOKE EXECUTE не выполняется вовсе. Самая важная часть (закрыть PUBLIC-EXECUTE) оказывается заблокирована невыполненной второстепенной частью.

**ВЫВОД (3).** EXCEPTION WHEN others → RAISE NOTICE (строки 107-109) даёт fail-open без диагностики: миграция проходит, функция остаётся с PUBLIC-EXECUTE — тот самый P0-класс, ради которого миграция написана. NOTICE в логах миграции при этом легко пропустить.

**Исправление (точка входа …:95-109).**

1. Порядок: сначала REVOKE (главное), потом ALTER FUNCTION … SET search_path.
2. Раздельные EXCEPTION-обработчики: сбой ALTER не должен отменять уже сделанный REVOKE.
3. Не глотать ошибку: писать её в постоянную таблицу-аудит (например, onitask_private.guard_audit) либо поднимать флаг, который проверяет контрольный блок.
4. Явно пропускать (и логировать) функции, чей владелец не postgres — иначе гард создаёт ложное ощущение защищённости.

### F5 (MINOR) — LIKE 'public.%' шире, чем кажется

**ФАКТ.** В БД нет ни одной схемы, подпадающей под public.% (ФАКТ: 0 совпадений; список схем: auth, cron, extensions, graphql, graphql_public, net, onitask_private, pgbouncer, public, realtime, storage, supabase_migrations, tracker, vault).

**ВЫВОД.** В LIKE точка — любой символ, поэтому LIKE 'public.%' совпадёт и с public_api.fn(). Схемы с таким именем сегодня нет, риск латентный.

**Исправление (точка входа …:80).** Использовать явную точку как точку: d.object_identity ~ '^public[.]'.

### F6 (MINOR) — шаблон search_path не покрывает onitask_private

**ФАКТ.** Ни одна из 112 функций public не вызывает onitask_private.* без полной квалификации (ФАКТ: 0 совпадений; init_workspace_columns обращается к tracker.* квалифицированно и имеет search_path = ""). Конвенция «приватные вызовы — с полным именем» уже зафиксирована в коде.

**ВЫВОД.** Для новых функций, написанных по этой конвенции, шаблон 'public','extensions','pg_temp' (строка 96) безопасен. Если конвенция нарушится, вызов упадёт в рантайме — это заметно, но лучше зафиксировать в комментарии миграции.

### F7–F12 — подтверждённые не-проблемы (INFO)

- **F7.** Расширения: объектов расширений в public нет (ФАКТ: 0), все расширения живут в extensions / pg_catalog / vault (ФАКТ: pg_extension.extnamespace). Рекомендация на будущее — исключать extension-owned объекты из гарда.
- **F8.** Конфликтов с существующими event trigger'ами нет. В БД их 6 (ФАКТ: issue_graphql_placeholder (sql_drop), pgrst_ddl_watch (ddl_command_end), pgrst_drop_watch (sql_drop), issue_pg_cron_access, issue_pg_net_access, issue_pg_graphql_access (ddl_command_end)), все — владелец supabase_admin, все включены. Имена уникальны, объекты не пересекаются. Порядок срабатывания при нескольких триггерах на одном событии — алфавитный по имени (ФАКТ, проверено пробой: триггеры p180_aaa / p180_zzz дали порядок A_aaa → Z_zzz), значит guard_public_function_execute ('g') отработает **до** issue_pg_* и pgrst_ddl_watch ('p') → перезагрузка схемы PostgREST произойдёт уже после изменения прав. NOTIFY pgrst, 'reload schema' (строка 193) дублирует автоматику pgrst_ddl_watch и соответствует конвенции 177/178/179.
- **F9.** Проверка (c) валидна: event trigger срабатывает и на DDL внутри DO-блока (ФАКТ: probe-функция, созданная внутри DO, получила acl = {postgres=X/postgres,service_role=X/postgres} и явный search_path).
- **F10.** Идемпотентность подтверждена: CREATE OR REPLACE FUNCTION (строка 64) + DROP EVENT TRIGGER IF EXISTS / CREATE EVENT TRIGGER (строки 122-125) + удаление probe-функции (строка 185) — двойной прогон в одной транзакции завершился без ошибок.
- **F11.** SQL injection нет: object_identity формирует сервер (не пользовательский ввод), format('%s') подставляет только идентификатор. to_regprocedure корректно разобрал сигнатуры с типом из расширения (public.p180_vec(extensions.vector)) и с DEFAULT (public.p180_def(int, text)) — гард отработал в обоих случаях (ФАКТ).
- **F12.** SECURITY DEFINER + SET search_path = '' в гарде корректен: внутри используются только pg_catalog-функции (pg_event_trigger_ddl_commands(), to_regprocedure, format, pg_proc), а pg_catalog ищется неявно даже при пустом search_path (ФАКТ: все пробы отработали). Внешний доступ закрыт (строка 116); у anon нет USAGE на onitask_private (ФАКТ).

---

## 4. Побочные эффекты для живого приложения

**ФАКТ.** Текущее состояние боевой БД после 179: 112 функций в public; EXECUTE у PUBLIC — 0; у anon — 0; у authenticated — 3 (get_task_feed, send_alert_immediate, task_full_id); у service_role — 112; SECURITY DEFINER с PUBLIC-EXECUTE — 0; функций без явного search_path — 0; RLS-политик, вызывающих функции из public, — 0 (в политиках только onitask_private.* и auth.uid()).

**ВЫВОД.** Гард срабатывает только на *новых* CREATE FUNCTION / CREATE OR REPLACE FUNCTION в public, поэтому **ни одна существующая функция и ни один существующий RPC приложения не меняются** — регресса для работающего приложения нет.

**ФАКТ.** Все .rpc()-вызовы приложения (src/app/api/**, src/lib/**, lib/**) идут через createServerClient() (lib/supabase.ts:30), который использует **service_role** (обходит RLS). Гард выдаёт service_role EXECUTE новым функциям (строка 106) → серверные вызовы продолжат работать. Браузерного .rpc() нет.

**ВЫВОД.** Риск для приложения — не «гард сломает то, что работает», а обратный сценарий: F3 (тихий отзыв authenticated при CREATE OR REPLACE) — это как раз ломает работающее.

---

## 5. Идемпотентность и порядок команд

- BEGIN; (строка 58) … COMMIT; (строка 189) — соответствует конвенции 177/178/179 (ФАКТ: те же файлы используют ту же структуру); сама миграция в БД **не применена**.
- NOTIFY pgrst, 'reload schema' после COMMIT (строка 193) — корректно, совпадает с 177/178/179.
- Контрольный блок (строки 131-187) при RAISE EXCEPTION откатывает всю транзакцию миграции — механизм «миграция не применяется, если гард не работает» задуман верно; проблема в том, что он срабатывает ложно (F1/F2).

---

## 6. Что осталось непроверенным (ДОП.)

1. **ДОП.** Прогон миграции 180 на боевой БД (запись в supabase_migrations, NOTIFY) — не выполнялся и не должен выполняться без отдельного решения владельца.
2. **ДОП.** Фактическое поведение гарда после применения к боевой БД: подтверждено только прогоном в откатываемой транзакции.
3. **ДОП.** Сценарий «DDL выполняется ролью, отличной от postgres» (F4) — эмпирически не воспроизведён: в БД нет роли без членства postgres, у которой есть CREATE на public; вывод сделан из pg_auth_members и требований к владению.
4. **ДОП.** Поведение aclexplode / предлагаемого исправления F1–F2 на боевой БД — проверено только патчем строк на прогоне; финальный текст патча владелец должен утвердить.
5. **ДОП.** Поведение гарда при CREATE EXTENSION с объектами в public (F7) — в БД таких расширений нет.
6. **ДОП.** Нагрузочный аспект: event trigger добавляет ALTER FUNCTION + REVOKE + GRANT на каждую новую функцию в public; массовый DDL (генерация сотен функций) замедлится. Не измерялось.

---

## 7. Итоговый вердикт

**FAIL** — в текущем виде миграция неприменима: контрольный блок (строки 153 и 178) содержит неверный шаблон детекции PUBLIC-EXECUTE и всегда бросает RAISE EXCEPTION (ФАКТ: прогон на боевой БД как есть → P0001 … acl={postgres=X/postgres}), откатывая транзакцию.

Механизм гарда при этом **работает** (ФАКТ: прогон с исправленными проверками проходит целиком; отдельно подтверждены закрытие PUBLIC-EXECUTE, выдача service_role, явный search_path, сохранение авторского search_path, неприкосновенность чужих схем, работа на DDL внутри DO, разбор сигнатур с типами из extensions).

**Требуется до применения:**

- **Обязательно (F1, F2)** — две строки: заменить детекцию PUBLIC-EXECUTE в контрольном блоке на проверку через aclexplode (grantee = 0).
- **Желательно (F3)** — не отзывать anon/authenticated у функций, созданных через CREATE OR REPLACE FUNCTION; иначе следующая правка task_full_id тихо сломает запись задач.
- **Желательно (F4)** — REVOKE первым и отдельной обработкой ошибки; ошибки не терять в NOTICE.

После F1–F4 вердикт — **PASS_WITH_FIXES** (F5/F6 — улучшения).


---

# Раунд 2 — исправления по итогам ревью и повторная проверка

**Дата:** 2026-12-19
**Вердикт после исправлений: PASS_WITH_FIXES** (в текущем виде готова к применению к боевой БД; остаточные риски — в разделе 6)

## 1. Что исправлено

| # | Находка | Исправление | Где |
|---|---|---|---|
| F1 | Контроль (b) ложно определял PUBLIC-EXECUTE по подстроке `'=X/'` (матчило и владельческую запись `postgres=X/postgres`) | Публичный грант определяется структурой ACL: `aclexplode(...), grantee = 0`; текст ACL только в сообщении об ошибке | миграция 180, блок (b) |
| F2 | Контроль (c) — тот же дефект | То же исправление + отдельная проверка через `has_function_privilege('authenticated', …)` | миграция 180, блок (c) |
| F3 | `CREATE OR REPLACE` тихо снимал EXECUTE у anon/authenticated | Гард больше **не трогает** anon/authenticated вообще; их недоступность обеспечивается слоем 1 (default ACL), а явные гранты автора переживают пересоздание | миграция 180, слой 1 + `guard_apply_one` |
| F4 | Fail-open: ошибка проглатывалась через NOTICE | Сбои пишутся в `onitask_private.guard_audit` и выдаются как WARNING; REVOKE идёт первым, поэтому сбой последующих шагов не отменяет закрытие PUBLIC | миграция 180, `guard_apply_one` + контроль (e) |
| F5 | `LIKE 'public.%'` (точка = любой символ) | Фильтр по `d.schema_name = 'public'` (точное совпадение) + `d.classid = 'pg_proc'::regclass` + `NOT d.in_extension` | миграция 180, функция-гард |
| F6 | Шаблон search_path без onitask_private | Оставлено как есть: конвенция «приватные вызовы — с полной квалификацией» уже зафиксирована в коде (ФАКТ: 0 неквалифицированных вызовов) и закреплена комментарием в шапке миграции | шапка миграции |
| — | Разбор `object_identity` через `to_regprocedure` ненадёжен (у функции с аргументом DEFAULT идентичность неоднозначна) | OID берётся напрямую из `pg_event_trigger_ddl_commands().objid`; сигнатура для REVOKE/GRANT — `pg_get_function_identity_arguments()` | миграция 180, `guard_apply_one` |
| — | `aclexplode` не принимает `text` | Переменная объявлена как `aclitem[]`, `acldefault('f', proowner)` подставлен для случая `proacl IS NULL` | миграция 180, блоки (b)/(c)/(d) |
| — | `REVOKE ALL ON SCHEMA onitask_private FROM authenticated` сломал бы 38 RLS-политик | Строка удалена. ФАКТ: `onitask_private` = `{postgres=UC, authenticated=U, service_role=U}` — у authenticated есть USAGE, и на эту схему ссылаются политики `user_workspace_ids()`, `is_workspace_admin()`, `can_edit_task()` и др. | миграция 180, часть 0 |

## 2. Ключевые новые факты (ФАКТ, боевая БД, откатываемые транзакции)

1. **`command_tag` не различает CREATE и CREATE OR REPLACE.** Для `CREATE OR REPLACE FUNCTION` в `pg_event_trigger_ddl_commands()` приходит `command_tag = 'CREATE FUNCTION'` — то же значение, что и у обычного CREATE. Различить можно только по `d.command`, но это тип `pg_ddl_command`, который нельзя привести к тексту (`ERROR: cannot display a value of type pg_ddl_command`). Поэтому гард не опирается на tag и не строит логику на различии CREATE/CREATE OR REPLACE.
2. **PostgreSQL сохраняет ACL при `CREATE OR REPLACE FUNCTION`.** Проверено без гарда: функция с `GRANT EXECUTE TO authenticated` сохраняет и ACL (`{=X, postgres, anon, authenticated, service_role}`), и право `authenticated` после пересоздания. Именно поэтому снятие прав в гарде было ложной поломкой, а не защитой.
3. **`ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated` работает.** После команды default ACL роли postgres в public = `{postgres=X, service_role=X}`, и новая функция получает `proacl = {=X, postgres=X, service_role=X}` — без anon и authenticated. Это и есть слой 1: браузерные роли больше не достаются новым функциям.
4. **`ALTER DEFAULT PRIVILEGES … REVOKE … FROM PUBLIC` НЕ работает** — грант `=X` остаётся (подтверждено отдельной пробой). Ровно поэтому нужен event trigger с явным `REVOKE EXECUTE … FROM PUBLIC` (слой 2).
5. **Default ACL роли `supabase_admin` в public выдаёт EXECUTE anon и authenticated** (`{postgres=X/supabase_admin, anon=X/supabase_admin, authenticated=X/supabase_admin, service_role=X/supabase_admin}`). Изменить default ACL другой роли postgres не может (не суперпользователь). Все 112 существующих функций public принадлежат postgres (ФАКТ), миграции репозитория выполняются от postgres.

## 3. Итоговая конструкция (три слоя)

| Слой | Механизм | Что закрывает |
|---|---|---|
| 1 | `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated` | Браузерные роли не достаются новым функциям (в т.ч. созданным через CREATE OR REPLACE) |
| 2 | Event trigger `guard_public_function_execute` на `ddl_command_end` | PUBLIC-EXECUTE (`=X`, снять из default ACL нельзя) + явный `search_path` + `GRANT … TO service_role` |
| 3 | Контрольный `DO`-блок (a)–(e) | Миграция откатывается целиком, если гард не сработал или записал сбой в `guard_audit` |

Ключевое отличие от первой версии: гард **не отзывает** права у anon/authenticated, а явные `GRANT` автора переживают `CREATE OR REPLACE`. Три функции, намеренно доступные `authenticated` (`task_full_id`, `send_alert_immediate`, `get_task_feed`), больше не могут быть сломаны правкой триггерной функции.

## 4. Проверка на боевой БД (откатываемые транзакции)

Прогон миграции целиком + матрица проб, всё в одной транзакции с `ROLLBACK`:

| Проба | Результат | Ожидаемо |
|---|---|---|
| Новая функция `public.p180_plain()` | acl `{postgres=X, service_role=X}`, anon=false, auth=false, pub=false, svc=true, search_path=`public, extensions, pg_temp` | ✅ |
| Функция с аргументом `DEFAULT` | acl `{postgres=X, service_role=X}`, anon=false, pub=false, search_path задан | ✅ (баг с `object_identity` устранён) |
| Явный `search_path` автора | сохранён (`search_path=public`) | ✅ авторское не перетирается |
| `CREATE OR REPLACE` после `GRANT … TO authenticated` | authenticated=true, pub=false, svc=true | ✅ явный грант пережил пересоздание |
| Функция в чужой схеме `p180_other` | acl=null, anon=true, pub=true, search_path пуст | ✅ чужие схемы не тронуты |
| Функции гарда | anon=false, authenticated=false | ✅ недоступны извне |
| `guard_audit` | 0 записей | ✅ сбоев нет |
| Event trigger | активен (evt=1) | ✅ |
| default ACL postgres/public/f | `{postgres=X, service_role=X}` | ✅ слой 1 сработал |
| USAGE на `onitask_private` | anon=false, authenticated=true (без изменений) | ✅ политики не сломаны |

**Идемпотентность:** тело миграции дважды подряд в одной транзакции — без ошибок, результат идентичен одному прогону (acl `{postgres=X, service_role=X}`, anon=false, pub=false, audit=0, evt=1).

**Чистота отката (ФАКТ, проверено ПОСЛЕ откатов):** `evt_left=0`, `probe_left=0`, `migprobe_left=0`, `audit_tbl_left=0`, `other_schema_left=0`; `onitask_private` содержит только 7 исходных функций политик. Baseline не изменился: public_exec=0, anon_reach=0, mutable_sp=0, svc=112, event trigger'ов 6, `schema_migrations` max=`20261219180000` (миграция 180 не применена). Счётчики строк: tasks=274, workspaces=5, task_comments=140, agent_runs=17, enrichment_queue=5, dispatch_outbox=0, task_events=10.

## 5. Требования к будущим миграциям (обновлённые)

1. Новая функция в `public`, доступная из приложения под `authenticated`, требует явного `GRANT EXECUTE ON FUNCTION … TO authenticated` **после** CREATE. Это следствие слоя 1: default ACL больше не выдаёт браузерным ролям права автоматически. Вторая возможность — создать функцию в другой схеме.
2. Приватные вызовы (`onitask_private.*`) — только с полной квалификацией: шаблон `search_path` гарда приватную схему не включает.
3. Явный `search_path` автора гард не перетирает.

## 6. Осталось непроверенным (ДОП.)

1. **ДОП.** Фактическое поведение гарда после применения к боевой БД (подтверждено только прогоном в откатываемой транзакции).
2. **ДОП.** Сценарий «DDL от роли ≠ postgres» — эмпирически не воспроизведён; остаётся остаточным риском (см. F4 в разделе 2, пункт 5). При сбое попадёт в `onitask_private.guard_audit` и в WARNING.
3. **ДОП.** Нагрузочный аспект: на каждую новую функцию в public гард делает `ALTER FUNCTION` + `REVOKE` + `GRANT`. Массовый DDL (сотни функций) замедлится — не измерялось.
4. **ДОП.** Поведение гарда при `CREATE EXTENSION` с объектами в public — в БД таких расширений нет.


## 7. Раунд 3 — детектор остаточного риска (добавлен после ревью)

**Находка, закрытая в раунде 3 (MAJOR по существу, но не из ревью агента):**
остаточный риск из раунда 2 был зафиксирован только в шапке миграции, но
гард о нём **не сигналил**. Если функцию в `public` создаст не `postgres`
(`supabase_admin` — суперпользователь, `CREATE` на `public` есть только у
`pg_database_owner`, `postgres` и `supabase_admin`; ФАКТ), то гард не сможет
отозвать у неё права, и функция останется доступной браузерным ролям **молча**.

**Исправление:** в `guard_apply_one` добавлена проверка (4) — после обработки
функции проверяется `has_function_privilege('anon', …)`. Если функция всё ещё
достижима для `anon`, гард пишет запись в `onitask_private.guard_audit`
и поднимает `WARNING`. DDL при этом не падает.

**Почему проверяется только `anon`, а не ещё и `authenticated`:** наличие
EXECUTE у `authenticated` бывает намеренным (`task_full_id`,
`send_alert_immediate`, `get_task_feed`), и такой случай — не дефект, а
авторское решение. Ложное срабатывание детектора на `authenticated` записало
бы в аудит нормальные случаи и валило бы миграцию пунктом (e).

**Пункт (e) контрольного блока уточнён:** он сравнивает текущее число записей
аудита со снимком, сделанным **в начале** контрольного блока. Раньше он
проверял таблицу целиком, и накопленные записи от прошлых срабатываний валили
бы повторный прогон миграции.

**Проверка после правки (ФАКТ, откатываемые транзакции):** матрица проб без
изменений — новая функция закрыта (`acl={postgres, service_role}`, anon=false,
pub=false, поиск `search_path=public, extensions, pg_temp`), аргумент
`DEFAULT` разбирается, явный `search_path` автора сохранён,
`CREATE OR REPLACE` сохраняет `GRANT … TO authenticated`, чужие схемы не
тронуты, функции гарда недоступны извне, `guard_audit` — 0 записей,
USAGE на `onitask_private` не изменился (anon=false, authenticated=true).
Идемпотентность (двойной прогон) — без ошибок, результат идентичен.
Откат чистый: `evt_left=0`, `probe_left=0`, `audit_tbl_left=0`,
`other_schema_left=0`; baseline без изменений (public_exec=0, anon_reach=0,
mutable_sp=0, svc=112, 6 event trigger'ов, `schema_migrations` max=`20261219180000`);
счётчики строк прежние.
