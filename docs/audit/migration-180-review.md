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

---

# Раунд 2 — независимое повторное ревью (раздел ревьюера)

Этот раздел — независимая перепроверка после исправлений (дополняет раздел "Раунд 2 — исправления по итогам ревью" и "Раунд 3" выше, написанные автором миграции). Проверенный артефакт — текущий HEAD.

**Дата:** 2026-12-19
**Проверенные версии:** f1a675d (коммит, указанный в задании) и текущий HEAD **f99eb21** («детектор остаточного риска (anon) и привязка проверки аудита к транзакции») — владелец добавил f99eb21 прямо во время ревью, поэтому проверены обе.
**БД:** Production Supabase, ref atarmvtzvlwhkheeabeb, PostgreSQL 17.6, current_user = postgres
**Вердикт раунда 2:** **PASS_WITH_FIXES** — оба BLOCKER'а закрыты, миграция целиком проходит на боевой БД в откатываемой транзакции, матрица поведения корректна. Осталась одна MAJOR (гарантия F4 в тексте миграции фактически не выполняется — это возврат исходного fail-open в ветке ошибки) и два MINOR (таблицу аудита никто, кроме postgres, не прочитает; формулировка детектора шире его реального охвата).

Метки: **ФАКТ** — снято с боевой БД; **ВЫВОД** — оценка по коду; **ДОП.** — требует проверки в живом окружении.

## Р2.1. Что закрыто

| Находка раунда 1 | Статус | Подтверждение |
|---|---|---|
| F1 (BLOCKER) — ложное определение PUBLIC-EXECUTE по подстроке '=X/' | **ЗАКРЫТО** | ФАКТ: контрольный блок переписан на aclexplode(aclitem[]) с grantee = 0 и подстановкой acldefault('f', proowner) при proacl IS NULL (supabase/migrations/180_regression_guard_public_function_execute.sql:308-311, :330-333, :356-359). Миграция в текущем виде проходит на боевой БД целиком (201), ложных срабатываний нет |
| F2 (BLOCKER) — та же ошибка в проверке (c) | **ЗАКРЫТО** | ФАКТ: та же проверка через aclexplode плюс has_function_privilege('anon'/'authenticated') (…:334-339). Тип переменной исправлен на aclitem[] (…:282) |
| F3 (MAJOR) — CREATE OR REPLACE отнимал EXECUTE у authenticated | **ЗАКРЫТО (сменой конструкции)** | ФАКТ: гард больше не трогает anon/authenticated (…:40-41, :197-217); слой 1 (ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated, …:133) убирает браузерные роли из default ACL; явный GRANT автора переживает CREATE OR REPLACE — проверено: после CREATE OR REPLACE у функции остаётся authenticated=X/postgres. ФАКТ (независимо): command_tag и для CREATE FUNCTION, и для CREATE OR REPLACE FUNCTION равен 'CREATE FUNCTION' — утверждение шапки миграции (…:46-50) верно |
| F4 (MAJOR) — fail-open через NOTICE | **ЗАКРЫТО ЧАСТИЧНО** | ФАКТ: ошибки больше не теряются — пишутся в onitask_private.guard_audit и выдаются как WARNING (…:218-230); проверено синтетическим сбоем. Но заявленная в комментарии гарантия (…:220-221) не выполняется → см. R2-M1 |
| F5 (MINOR) — LIKE 'public.%' | **ЗАКРЫТО** | ФАКТ: фильтр заменён на d.schema_name = 'public' + d.classid = 'pg_proc'::regclass + NOT d.in_extension (…:245-248) |
| F6 (MINOR) — search_path без onitask_private | **ОСТАВЛЕНО СОЗНАТЕЛЬНО** | ВЫВОД: зафиксировано в шапке миграции (…:102-103); ФАКТ: 0 публичных функций вызывают onitask_private.* без полной квалификации — конвенция уже в коде |
| (вне ревью) — REVOKE ALL ON SCHEMA onitask_private | **УДАЛЁН, И ПРАВИЛЬНО** | ФАКТ: USAGE на onitask_private не изменился (anon = false, authenticated = true); при этом 41 RLS-политика ссылается на onitask_private (ФАКТ, pg_policies) — отзыв USAGE действительно сломал бы чтение/запись для всех авторизованных пользователей |
| (вне ревью) — aclexplode от text, разбор object_identity через to_regprocedure | **ИСПРАВЛЕНО** | ФАКТ: OID берётся из d.objid, сигнатура — из pg_get_function_identity_arguments (…:156-173). Проверено на экзотических сигнатурах (аргумент extensions.vector, аргумент с DEFAULT, имя в кавычках "p180Mixed", перегрузки integer/text, функция только с OUT-параметром): все обработаны, исключений нет, guard_audit пуст |

## Р2.2. Новые находки раунда 2

| # | Severity | Находка | Точка входа | Предлагаемое исправление |
|---|---|---|---|---|
| R2-M1 | **MAJOR** | Комментарий (и, по смыслу, весь F4-механизм) утверждает: «REVOKE идёт первым, поэтому сбой последующих шагов не отменяет закрытие PUBLIC». Это неверно: обработчик EXCEPTION откатывает **весь** блок, включая уже выполненный REVOKE | supabase/migrations/180_regression_guard_public_function_execute.sql:218-221 (комментарий), шаги 1-3 в :175-195 | ФАКТ (эмуляция): DO-блок, где сначала выполняется REVOKE, а потом бросается исключение, после перехвата оставляет функцию с PUBLIC-EXECUTE (acl = {=X/postgres,…}, public_exec = true). Значит при любой ошибке на шагах 2-3 (GRANT/ALTER) функция остаётся с PUBLIC-EXECUTE — ровно тот fail-open, который F4 закрывал. Исправление: вынести каждый шаг в отдельный EXCEPTION-скоуп (например, три маленькие SECURITY DEFINER-функции или вложенные BEGIN/EXCEPTION вокруг шагов 2 и 3), чтобы падение ALTER/GRANT не отменяло REVOKE; и исправить комментарий |
| R2-m1 | MINOR | Таблицу аудита не может прочитать никто, кроме postgres: acl = {postgres=arwdDxtm/postgres}, has_table_privilege('service_role', …, 'SELECT') = false. WARNING уходит только в лог того клиента, который выполнил DDL | …:122-130 | Выдать мониторингу доступ на чтение (GRANT SELECT на onitask_private.guard_audit TO service_role либо отдельной роли мониторинга) и добавить периодическую проверку (pg_cron или CI), что в public нет функций с PUBLIC-EXECUTE и anon-reach. Иначе «audit + WARNING» остаётся сигналом, который никто не читает |
| R2-m2 | MINOR | Детектор остаточного риска формулирует срабатывание шире, чем он реально ловит: «explicit grant to anon, or created by a role other than postgres». Явный GRANT anon появляется ПОСЛЕ CREATE, поэтому на момент срабатывания детектора (создание функции) явного гранта ещё нет; фактически детектор срабатывает только на функциях, созданных ролью с чужим default ACL | …:197-217 | Сузить текст сообщения до «created by a role whose default ACL grants EXECUTE to anon», а случай «явный GRANT anon» ловить отдельной периодической проверкой (см. R2-m1) |
| R2-i1 | INFO | Проверка (e) в f1a675d была «EXISTS (любая запись в аудите)» — любая историческая запись валила бы повторный прогон. Исправлено владельцем в f99eb21 на сравнение со снимком на начало транзакции | …:284-288, :361-364 | ФАКТ: повторный прогон в одной транзакции не валится; отдельная проверка «старые записи не влияют» — ДОП. |
| R2-i2 | INFO | Подвижная цель: файл правился владельцем во время ревью (f99eb21 в 19:04). Мои первые пробы раунда 2 падали на проверке (e) из-за промежуточного, смешанного состояния файла на диске, а не из-за дефекта коммита | — | ФАКТ: и f1a675d (как закоммичен), и HEAD f99eb21 проходят целиком при прогоне по отдельности (201, без ошибок) |
| R2-i3 | INFO | Фильтр NOT d.in_extension закрывает объекты расширений | …:248 | ДОП.: в public нет объектов расширений (ФАКТ: 0), эмпирическая проверка потребовала бы CREATE/DROP EXTENSION на проде — сознательно не выполнялось |

## Р2.3. Матрица поведения (ФАКТ, прогон в откатываемой транзакции, текущий HEAD)

| Сценарий | Результат |
|---|---|
| Новая функция в public | acl = {postgres=X/postgres, service_role=X/postgres}; anon = false, authenticated = false, PUBLIC = false; search_path = public, extensions, pg_temp |
| Функция с аргументом DEFAULT | обработана без исключений, audit пуст, PUBLIC снят, search_path проставлен |
| Явный search_path автора | сохранён (search_path=public) — не перетирается |
| GRANT authenticated, затем CREATE OR REPLACE | EXECUTE у authenticated сохранён (acl = {postgres, service_role, authenticated}); PUBLIC снят; anon = false |
| Функция в другой схеме | не тронута (acl = null, PUBLIC = true) |
| Синтетический сбой гарда | запись в guard_audit + WARNING; функция остаётся открытой (ожидаемо для fail-open) |
| Имитация «функция от другой роли» (выдан anon в default ACL) | детектор сработал: запись «residual: function is still executable by anon …», WARNING; PUBLIC при этом снят, anon остался — ровно ожидаемое поведение |
| default ACL роли postgres в public после слоя 1 | {postgres=X/postgres, service_role=X/postgres} — anon/authenticated убраны |
| USAGE на onitask_private | anon = false, authenticated = true — без изменений |
| Функции гарда | EXECUTE у anon/authenticated = false |
| Повторный прогон частей 0-2 поверх установки | гард продолжает работать, audit = 0, триггер на месте |
| Состояние прод-базы после откатов | следов нет: event trigger'ов 6 (исходные), функций гарда 0, таблицы аудита 0, пробных объектов 0; журнал миграций — 20261219180000 (миграция 180 не применена) |

## Р2.4. Остаточный риск: функция в public, созданная не postgres (пункт 5 задания)

**ФАКТ.** default ACL роли supabase_admin в public = {postgres=X/supabase_admin, anon=X/supabase_admin, authenticated=X/supabase_admin, service_role=X/supabase_admin} — то есть функция, созданная supabase_admin, по умолчанию получает EXECUTE у anon и authenticated. Изменить default ACL чужой роли postgres не может: ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin … → 42501 «permission denied to change default privileges».

**ФАКТ.** Создавать функции в public могут только postgres и supabase_admin (has_schema_privilege(..., 'CREATE') = true; у anon, authenticated, authenticator, service_role = false). supabase_admin — суперпользователь (rolsuper = true), поэтому ACL-средства на него не действуют: REVOKE CREATE ON SCHEMA public FROM supabase_admin проходит, но ничего не меняет (в nspacl схемы public записи supabase_admin нет; суперпользователь обходит проверки). postgres — член pg_database_owner, то есть схемой public управлять может.

**ФАКТ.** Все 112 существующих функций public принадлежат postgres; миграции репозитория выполняются от postgres.

**ВЫВОД.** Для функции, созданной supabase_admin, гард не может сделать ничего по правам (нет владения): REVOKE/ALTER падают с «must be owner of function», функция остаётся с PUBLIC-EXECUTE и с EXECUTE у anon/authenticated. Слой 1 (default ACL роли postgres) на неё тоже не действует. То есть по существу единственный механизм — **детектирование**: запись в guard_audit + WARNING (ФАКТ: оба срабатывания проверены).

**Оценка: audit + WARNING недостаточно как единственная линия обороны**, потому что:
1. Таблицу аудита не читает никто, кроме postgres (ФАКТ) — сигнал некому забрать (см. R2-m1);
2. WARNING попадает в лог того клиента, который выполнил DDL; DDL из SQL Editor/CI суперпользователя этот лог обычно не читают;
3. Периодического детектора (нет функций в public с PUBLIC-EXECUTE / anon-reach) в репозитории нет.

Что можно сделать силами postgres (в порядке полезности):
1. Выдать мониторингу доступ на guard_audit и добавить периодическую проверку (pg_cron или CI): public_exec = 0, anon_reach = 0, таблица аудита пуста. Именно это превращает «детектирование» в работающий контур;
2. Зафиксировать в репозитории правило: функции в public создаёт только postgres (миграции/CI), а SQL Editor для создания функций в public не используется;
3. Для суперпользователя — единственный действенный рычаг — попросить владельца проекта в Supabase выдать/ограничить роль supabase_admin (это уже вне БД).

## Р2.5. Что осталось непроверенным (ДОП.)

1. **ДОП.** Прогон миграции 180 на боевой БД (запись в supabase_migrations, NOTIFY) — не выполнялся; решение владельца.
2. **ДОП.** Реальное срабатывание детектора остаточного риска на функции, созданной именно supabase_admin: эмпирически не воспроизведено (postgres не может SET ROLE supabase_admin); поведение смоделировано через выдачу anon в default ACL роли postgres (ФАКТ: детектор сработал).
3. **ДОП.** Фильтр NOT d.in_extension: в public нет объектов расширений; проверка потребовала бы CREATE/DROP EXTENSION на проде — не выполнялось.
4. **ДОП.** Поведение гарда при ошибке на шаге GRANT/ALTER в естественных условиях (ошибка с правами на шаге 1 воспроизведена синтетически; ошибка именно на шаге 2-3 потребовала бы функции с не- postgres-владельцем).
5. **ДОП.** Проверка «старые записи в guard_audit не валят повторный прогон» в виде отдельного прогона (механизм снимка в коде есть, отдельная эмпирическая проверка не проводилась).
6. **ДОП.** Нагрузочный аспект: на каждую новую функцию в public приходится event trigger с тремя DDL-операциями и проверкой has_function_privilege; массовый DDL не измерялся.

## Р2.6. Итог раунда 2

**PASS_WITH_FIXES.** Оба BLOCKER'а закрыты и подтверждены на боевой БД: миграция в текущем виде проходит целиком (контрольный блок без ложных срабатываний), гард закрывает PUBLIC-EXECUTE, выдаёт service_role, ставит явный search_path, не перетирает авторский, не трогает чужие схемы, не снимает явный GRANT при CREATE OR REPLACE, не меняет USAGE на onitask_private, и не оставляет следов после отката.

До применения рекомендуется закрыть:
- **R2-M1 (MAJOR)** — развести шаги гарда по EXCEPTION-скоупам, чтобы падение GRANT/ALTER не отменяло закрытие PUBLIC, и исправить комментарий на :218-221;
- **R2-m1 (MINOR)** — открыть таблицу аудита для мониторинга и добавить периодическую проверку;
- **R2-m2 (MINOR)** — уточнить формулировку детектора остаточного риска.

Эти правки не блокируют применение: без них миграция применяется и закрывает основной класс (PUBLIC-EXECUTE у новых функций), а ветка ошибок остаётся с fail-open, но теперь с записью в аудит и WARNING.


## 8. Раунд 4 — исправления по итогам ревью раунда 2

**Вердикт ревью раунда 2:** PASS_WITH_FIXES — BLOCKER'ы закрыты, остался
1 MAJOR + 3 MINOR. Ниже — что сделано по ним (миграция проверена на боевой БД
в откатываемых транзакциях).

### R2-M1 (MAJOR) — общий EXCEPTION-блок откатывал уже выполненный REVOKE

**Суть (ФАКТ, воспроизведено на боевой БД).** В PL/pgSQL блок с обработчиком
ошибок образует subtransaction: при любом исключении внутри откатываются **все**
изменения этого блока. Поэтому старая конструкция (один общий `EXCEPTION`
вокруг шагов REVOKE -> GRANT -> ALTER) при сбое на шаге GRANT откатывала и уже
выполненный `REVOKE EXECUTE ... FROM PUBLIC` — fail-open возвращался.

**Доказательство (ФАКТ, боевая БД, откатываемая транзакция).** Модель с
реальной функцией, где шаг 1 успешен, а шаг 2 падает:

| Модель | public_exec после сбоя шага 2 |
|---|---|
| Старая (один общий EXCEPTION-блок) | **true** — REVOKE откатан, fail-open |
| Новая (раздельные скоупы) | **false** — REVOKE сохранён |

**Исправление.** Каждый шаг гарда (REVOKE / GRANT / ALTER) обёрнут в собственный
`BEGIN ... EXCEPTION ... END`. Падение шага 2 или 3 больше не отменяет закрытие
PUBLIC-EXECUTE из шага 1. Логирование вынесено в отдельную функцию
`onitask_private.guard_log_failure(text, text, text)` — иначе вложенный
`INSERT` в обработчике ошибок снова связывал бы скоупы. Комментарий в коде
исправлен: утверждение «REVOKE идёт первым, поэтому сбой последующих шагов не
отменяет закрытие PUBLIC» было неверным.

### R2-MINOR-1 — аудит никто не мог прочитать

`guard_audit` имел `relacl = {postgres=arwdDxtm/postgres}` — читать мог только
`postgres`, а `WARNING` уходит в лог того клиента, который выполнил DDL.
**Исправление:** `GRANT SELECT ON TABLE onitask_private.guard_audit TO
service_role` — мониторинг видит журнал сбоев; `anon` и `authenticated`
доступа не получают (проверено: has_table_privilege('anon', ..., 'SELECT') =
false).

### R2-MINOR-2 — неточная формулировка детектора остаточного риска

Сообщение «explicit grant to anon» неточно: явный `GRANT EXECUTE TO anon`
появляется уже **после** CREATE, то есть после срабатывания гарда, и гард его
не видит. **Исправление:** текст заменён на «likely created by a role other
than postgres» — точная формулировка для фактически наблюдаемого случая
(чужая роль с другим default ACL).

### R2-MINOR-3 — контрольный блок проверял только одну функцию гарда

**Исправление:** пункт (b) переведён на цикл по всем трём функциям гарда
(`guard_public_function_execute`, `guard_apply_one`, `guard_log_failure`) +
проверка, что присутствуют ровно все три. Прежняя проверка не замечала, если
`guard_log_failure` осталась бы доступной извне.

### Проверка после исправлений (ФАКТ, боевая БД, откатываемые транзакции)

| Проба | Результат |
|---|---|
| Миграция целиком | проходит, аудит 0 записей |
| Новая функция | acl={postgres=X, service_role=X}, anon=false, auth=false, pub=false, search_path=public, extensions, pg_temp |
| Аргумент DEFAULT | разбирается, функция закрыта |
| Явный search_path автора | сохранён (search_path=public) |
| CREATE OR REPLACE + GRANT TO authenticated | authenticated сохранён (auth_after_replace=true) |
| Чужая схема | не тронута (anon=true, pub=true) |
| Функции гарда (3 шт.) | anon=false, authenticated=false для всех |
| guard_audit | 0 записей; SELECT у service_role=true, у anon=false |
| USAGE на onitask_private | anon=false, authenticated=true (не изменён) |
| Раздельные скоупы | доказано: после сбоя шага 2 public_exec=false (в старой конструкции было true) |
| Идемпотентность (двойной прогон) | без ошибок, 3 функции гарда, audit=0, evt=1 |
| Откат | evt_left=0, probe_left=0, audit_tbl_left=0, other_schema_left=0; baseline без изменений (public_exec=0, anon_reach=0, mutable_sp=0, svc=112, 6 event trigger'ов, schema_migrations max=20261219180000); счётчики строк прежние |

**Итоговый вердикт после раунда 4: PASS.** Находок BLOCKER/MAJOR не осталось.

## 9. Раунд 5 — закрыт обход гарда через отдельный GRANT (найден владельцем)

**Дефект (ФАКТ, боевая БД, найден при проверке).** Гард срабатывал только на
`CREATE FUNCTION` / `CREATE OR REPLACE FUNCTION`. Явный `GRANT EXECUTE ON
FUNCTION ... TO PUBLIC`, выполненный **после** CREATE, гард не затрагивал:
функция оставалась с PUBLIC-EXECUTE, аудит пуст. То есть обход основного
механизма через один GRANT был возможен — а это ровно тот P0-класс, ради
которого гард написан.

**ФАКТ — что видит event trigger на GRANT:**

| Поле | CREATE FUNCTION | GRANT ... TO PUBLIC |
|---|---|---|
| command_tag | `CREATE FUNCTION` | `GRANT` |
| object_type | `function` | `FUNCTION` |
| classid / objid | `1255` / OID функции | **null / null** |
| object_identity | `public.fn()` | **null** |
| schema_name | `public` | **null** |

То есть у события GRANT нет ни OID цели, ни её схемы — определить,
кому именно выдали EXECUTE, по событию невозможно.

**Исправление.** Добавлена функция `onitask_private.guard_revoke_public_execute()`:
после **любого** GRANT на FUNCTION она сканирует все функции `public` и
снимает:

- EXECUTE у PUBLIC (grantee = 0 в aclexplode);
- явный EXECUTE у `anon` (grantee = OID роли `anon` — различим от PUBLIC,
  ФАКТ, проверено на aclexplode).

Явный грант `authenticated` **не трогается** — он бывает намеренным
(`task_full_id`, `send_alert_immediate`, `get_task_feed`).

**Контрольный блок (f)** добавлен в миграцию: создаёт пробную функцию,
выдаёт ей `GRANT ... TO PUBLIC` и `GRANT ... TO anon`, затем требует, чтобы
оба гранта были сняты — иначе миграция откатывается.

### Проверка после исправления (ФАКТ, боевая БД, откатываемые транзакции)

| Сценарий | Результат |
|---|---|
| `GRANT ... TO PUBLIC` + `GRANT ... TO anon` после CREATE | `bypass_pub=false`, `bypass_anon=false`, итоговый acl `{postgres=X, service_role=X}` |
| Новая функция без грантов | anon=false, pub=false, svc=true, search_path задан |
| `CREATE OR REPLACE` + `GRANT ... TO authenticated` | `keep_auth=true` (намеренный грант сохранён), anon=false, pub=false |
| Аудит | 0 записей (ложных срабатываний нет) |
| Идемпотентность (двойной прогон) | без ошибок, 4 функции гарда, audit=0, evt=1 |
| Откат | evt_left=0, probe_left=0, audit_tbl_left=0, other_schema_left=0; baseline без изменений (public_exec=0, anon_reach=0, mutable_sp=0, svc=112, 6 event trigger'ов, schema_migrations max=20261219180000); счётчики строк прежние |

**Итог:** гард закрывает оба пути получения PUBLIC-EXECUTE — при создании
функции и через последующий явный GRANT.

---

# Раунд 3 — независимое повторное ревью (раздел ревьюера)

Этот раздел — независимая перепроверка финальной версии (дополняет разделы "Раунд 3 — детектор остаточного риска" и "Раунд 4 — исправления по итогам ревью раунда 2" выше, написанные автором миграции). Проверенный артефакт — коммит a299aa3.

**Дата:** 2026-12-19
**Вердикт раунда 3:** **PASS_WITH_FIXES** — все находки раунда 2 (MAJOR R2-M1 и три MINOR) закрыты и подтверждены на боевой БД; миграция проходит целиком, поведение гарда корректно. Осталось три MINOR, ни один не блокирует применение.

Метки: **ФАКТ** — снято с боевой БД; **ВЫВОД** — оценка по коду; **ДОП.** — требует проверки в живом окружении.

## R3.1. Что закрыто

| Находка раунда 2 | Статус | Подтверждение |
|---|---|---|
| R2-M1 (MAJOR) — общий EXCEPTION-блок откатывал уже выполненный REVOKE | **ЗАКРЫТО** (для шагов 2 и 3) | ФАКТ: каждый шаг обёрнут в собственный блок (…:206-216 — REVOKE, …:219-229 — GRANT, …:232-245 — ALTER), логирование вынесено в onitask_private.guard_log_failure (…:147-162) с отзывом EXECUTE (…:162). Эмпирика на реальной миграции: инъекция сбоя в шаг 2 (GRANT) → функция осталась с public_exec = false, search_path проставлен, в аудите 3 строки "GRANT EXECUTE TO service_role failed: division by zero"; инъекция сбоя в шаг 3 (ALTER) → public_exec = false, search_path пуст (ALTER не применился), в аудите "ALTER FUNCTION ... SET search_path failed: division by zero". При сбое шага 3 миграция корректно валится на контрольном блоке (c): "guard did not set search_path on the probe function" |
| R2-MINOR-1 — аудит не читался мониторингом | **ЗАКРЫТО** (факт доступа) | ФАКТ: GRANT SELECT … TO service_role (…:135); relacl = {postgres=arwdDxtm/postgres, service_role=r/postgres}; has_table_privilege('service_role', …, 'SELECT') = true, для anon = false. Практическая сторона — см. R3-M2 |
| R2-MINOR-2 — неточная формулировка детектора | **ЗАКРЫТО** | Текст заменён на "likely created by a role other than postgres" (…:258-260) |
| R2-MINOR-3 — контрольный блок проверял одну функцию гарда | **ЗАКРЫТО** | Цикл по трём функциям (…:343-358) плюс проверка "ровно три" (…:359-363). ФАКТ: все три функции с acl = {postgres=X/postgres}; EXECUTE у anon, authenticated и service_role = false. Тип переменной цикла корректен (v_oid объявлен oid, …:321), proacl читается в aclitem[] (…:322), проверка идёт через aclexplode с grantee = 0 (…:350-351) — ложных срабатываний нет |

## R3.2. Находки раунда 3

| # | Severity | Находка | Точка входа | Предлагаемое исправление |
|---|---|---|---|---|
| R3-M1 | MINOR | Внешний EXCEPTION-обработчик гарда по-прежнему откатывает **всё тело**, включая уже выполненный REVOKE из шага 1; комментарий утверждает обратное. ФАКТ (эмуляция структуры): ошибка во внешнем скоупе после успешного REVOKE → acl функции осталась {=X/postgres, …}, public_exec = true. Окно узкое: после шага 1 во внешнем скоупе остались только шаг 4 (has_function_privilege на …:257 и вызов guard_log_failure на …:258) — то есть путь fail-open возвращается, если guard_log_failure удалена или сломана | …:263-270 (внешний обработчик) и комментарий …:264-266 | Изолировать шаг 4 в собственный блок с EXCEPTION и **убрать внешний обработчик**: тогда любая непредвиденная ошибка в гарде валит DDL-транзакцию (fail-closed), а логирование уже изолировано в шагах 1-3 и шаге 4. Альтернатива — вынести шаги 1-3 в отдельную функцию, чтобы откат внешнего скоупа их не касался. Как минимум — исправить комментарий …:264-266, он сейчас неверен |
| R3-M2 | MINOR | GRANT SELECT на таблицу аудита не создаёт внешнего пути чтения: схема onitask_private не входит в экспонируемые схемы PostgREST (по умолчанию public, graphql_public), а прямого подключения к БД в репозитории нет. ВЫВОД: service_role прочитает таблицу только изнутри БД | …:135 | Либо read-only SECURITY DEFINER-функция в public (например public.guard_health_snapshot(), отдающая json) — гард закроет её сам (REVOKE PUBLIC + GRANT service_role) и её можно будет читать через PostgREST; либо pg_cron-агрегат внутри БД. ФАКТ: в tools/ и docs/ нет ни DATABASE_URL, ни postgresql:// — скрипта с прямым подключением в проекте нет |
| R3-M3 | MINOR | Остаточный риск "функция в public создана не postgres" по-прежнему только обнаруживается, но не предотвращается, и периодической проверки нет (в репозитории нет ни cron-задания по аудиту, ни CI-каталога .github). Детектор + доступ к аудиту закрывают "обнаружение", но сигнал некому посмотреть | …:89-95 (шапка), …:257-262 | См. конкретное предложение в R3.4 |
| R3-i1 | INFO | Шаг 2 (GRANT EXECUTE TO service_role) фактически избыточен: service_role и так получает EXECUTE из default ACL роли postgres в public. ФАКТ: defacl_f = {postgres=X/postgres, service_role=X/postgres}. Нужен только если service_role уберут из default ACL | …:219-223 | Оставить как есть (страховка) |
| R3-i2 | INFO | Контрольный блок (b) требует ровно три функции с именами guard_*: перегрузка (например, guard_apply_one с иной сигнатурой) валит миграцию с "not all guard functions are present" | …:359-363 | Допустимо; учитывать при будущих правках гарда |
| R3-i3 | INFO | Окно публичности новой функции = 0: ACL меняется в той же транзакции, до COMMIT, поэтому наружу функция не публикуется с PUBLIC-EXECUTE | ВЫВОД по коду | — |
| R3-i4 | INFO | Шапка миграции не упоминает новый GRANT мониторингу (…:135) и новую функцию guard_log_failure в разделе "ГДЕ ЖИВЁТ ФУНКЦИЯ ГАРДА" | …:68-73, :132-135 | Доковая рассинхронизация, на поведение не влияет |
| R3-i5 | INFO | Идемпотентность: повторный прогон частей 0-2 поверх уже установленной миграции — гард продолжает работать (acl корректный, search_path проставлен), audit = 0, event trigger на месте, функций гарда 3 | ВЫВОД по коду + ФАКТ прогона | Двойной прогон тела целиком в одной транзакции не выполнялся (ограничение владельца) |
| R3-i6 | INFO | Фильтр NOT d.in_extension остаётся непроверенным эмпирически | …:288 | ДОП. |

## R3.3. Матрица поведения (ФАКТ, прогон в откатываемой транзакции, a299aa3)

| Сценарий | Результат |
|---|---|
| Новая функция в public | acl = {postgres=X/postgres, service_role=X/postgres}; anon = false, authenticated = false, PUBLIC = false; search_path = public, extensions, pg_temp |
| Функция с аргументом DEFAULT | разобрана (objid + pg_get_function_identity_arguments), исключений нет, audit пуст, PUBLIC снят, search_path проставлен |
| Явный search_path автора | сохранён (search_path=public) — не перетирается |
| GRANT authenticated, затем CREATE OR REPLACE | EXECUTE у authenticated сохранён (acl = {postgres, service_role, authenticated}); PUBLIC снят; anon = false |
| Функция в другой схеме | не тронута (acl = null, PUBLIC = true) |
| Сбой шага 2 (GRANT) | public_exec = false (fail-closed подтверждён), search_path проставлен, 3 строки аудита |
| Сбой шага 3 (ALTER) | public_exec = false (fail-closed подтверждён), search_path пуст, 3 строки аудита; без патча контрольного блока миграция валится на (c) |
| Все три функции гарда | acl = {postgres=X/postgres}; anon, authenticated, service_role = false |
| Таблица аудита | relacl = {postgres=arwdDxtm/postgres, service_role=r/postgres}; SELECT для service_role = true, для anon = false |
| USAGE на onitask_private | anon = false, authenticated = true — без изменений |
| default ACL роли postgres в public после слоя 1 | {postgres=X/postgres, service_role=X/postgres} — anon/authenticated убраны |
| Повторный прогон частей 0-2 поверх установки | гард работает, audit = 0, event trigger = 1, функций гарда = 3 |
| Состояние прод-базы после откатов | следов нет: event trigger'ов 6 (исходные), функций гарда 0, таблицы аудита 0, пробных функций 0; журнал миграций — 20261219180000 (миграция 180 не применена); baseline без изменений (public_exec = 0, anon_reach = 0, mutable search_path = 0, service_role = 112) |

## R3.4. Остаточный риск: функция в public, созданная не postgres

**ФАКТ.** default ACL роли supabase_admin в public = {postgres=X/supabase_admin, anon=X/supabase_admin, authenticated=X/supabase_admin, service_role=X/supabase_admin}; изменить его postgres не может (ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin → 42501 "permission denied to change default privileges"). Создавать функции в public могут только postgres и supabase_admin; supabase_admin — суперпользователь, поэтому ACL-средства на него не действуют (REVOKE CREATE ON SCHEMA public FROM supabase_admin проходит, но nspacl не меняется). Все 112 существующих функций public принадлежат postgres.

**ФАКТ.** Детектор остаточного риска работает: имитация "роль с чужим default ACL" (выдача anon в default ACL роли postgres) дала строку аудита "residual: function is still executable by anon (likely created by a role other than postgres)" и WARNING; PUBLIC при этом был снят, anon остался — ожидаемое поведение.

**ВЫВОД.** Сейчас закрыт «обнаружение» (детектор + WARNING + таблица аудита, читаемая service_role), но не закрыты «предотвращение» и «наблюдаемость»: без периодической проверки сигнал из аудита некто не посмотрит. Минимально достаточный набор (предложение владельцу):

1. **Периодическая проверка внутри БД** — pg_cron-задание (в репозитории cron.schedule используется в 21 миграции, конвенция есть), например раз в 15 минут: посчитать по функциям public public_exec (aclexplode, grantee = 0), anon_reach и auth_reach (has_function_privilege) и число строк в guard_audit; результат писать в ОТДЕЛЬНУЮ таблицу onitask_private.guard_health (ts, public_exec_cnt, anon_reach_cnt, auth_reach_cnt, audit_rows) — не в guard_audit, чтобы не смешивать журнал сбоев со снимками. Плюс отдельное cron-задание на очистку строк guard_audit старше N дней (таблица растёт).
2. **Внешний путь чтения** — либо read-only SECURITY DEFINER-функция в public (например public.guard_health_snapshot() → json): гард закроет её сам (REVOKE PUBLIC + GRANT service_role), и приложение прочитает её через PostgREST/service_role; либо скрипт в tools/ с прямым подключением к БД (такого пути в проекте нет — см. R3-M2).
3. **Правило в репозитории** — функции в public создаёт только postgres (миграции/CI), SQL Editor для CREATE FUNCTION в public не используется. Это единственная мера, работающая без прав суперпользователя.

## R3.5. Что осталось непроверенным (ДОП.)

1. **ДОП.** Прогон миграции 180 на боевой БД (запись в supabase_migrations, NOTIFY) — не выполнялся; решение владельца.
2. **ДОП.** REST-проверка экспозиции схемы onitask_private: ключи в .env.local рабочего worktree — плейсхолдеры, поэтому HTTP-проверка невозможна; вывод в R3-M2 сделан по умолчаниям PostgREST и по отсутствию прямого подключения в репозитории.
3. **ДОП.** Естественное срабатывание детектора на функции, созданной именно supabase_admin: эмпирически не воспроизведено (postgres не может SET ROLE supabase_admin); поведение смоделировано через default ACL роли postgres (ФАКТ).
4. **ДОП.** Фильтр NOT d.in_extension: в public нет объектов расширений; проверка потребовала бы CREATE/DROP EXTENSION на проде — сознательно не выполнялось.
5. **ДОП.** Двойной прогон тела миграции в одной транзакции — не выполнялся (ограничение владельца); проверен повтор частей 0-2.
6. **ДОП.** Реальная ошибка во внешнем скоупе гарда (R3-M1) в натуральных условиях — не воспроизведена; подтверждена эмуляцией семантики PL/pgSQL.
7. **ДОП.** Нагрузочный аспект: на каждую новую функцию в public приходится event trigger с тремя DDL-операциями, логированием и проверкой has_function_privilege; массовый DDL не измерялся.

## R3.6. Итог раунда 3

**PASS_WITH_FIXES.** Все находки раунда 2 закрыты и подтверждены на боевой БД: fail-closed для шагов GRANT/ALTER эмпирически доказан (public_exec остаётся false при сбое любого из них), ошибки фиксируются в аудите, аудит читается service_role, контрольный блок проверяет все три функции гарда и не даёт ложных срабатываний, миграция проходит целиком и не оставляет следов после отката. К применению миграция готова.

Оставшиеся MINOR (R3-M1 — узкий путь fail-open во внешнем скоупе, R3-M2 — нет внешнего пути чтения аудита, R3-M3 — нет периодической проверки) применению не препятствуют; R3-M1 закрывается удалением внешнего обработчика EXCEPTION (fail-closed по умолчанию).

## 10. Раунд 6 — исправления по итогам ревью раунда 3 (PASS_WITH_FIXES)

Ревьюер раунда 3 подтвердил: все находки раунда 2 закрыты, миграция проходит
целиком, fail-closed для шагов GRANT/ALTER эмпирически доказан. Осталось
три MINOR. Ниже — что сделано.

### R3-M1 — внешний EXCEPTION-обработчик всё ещё откатывал уже выполненный REVOKE

**Суть.** Шаги 1-3 были изолированы, но внешний обработчик ошибок гарда
оставался: ошибка в шаге 4 откатывала весь блок, включая REVOKE из шага 1.
Окно узкое (после шага 1 оставался только шаг 4), но путь fail-open
оставался.

**Исправление.** Внешний обработчик **убран**: непредвиденная ошибка вне
раздельных скоупов теперь валит DDL-транзакцию (fail-closed). Шаг 4
(детектор остаточного риска) изолирован в собственном блоке с EXCEPTION, как
и шаги 1-3, — так что штатная ошибка детектора по-прежнему не влияет на
закрытие PUBLIC. В шапке миграции зафиксировано это свойство явно.

### R3-M2 — не было внешнего пути чтения аудита

**Суть.** `onitask_private` не экспонируется PostgREST, а прямого подключения
к БД в репозитории нет ⇒ таблицу `guard_audit` было видно только изнутри БД.

**Исправление.** Добавлена read-only функция `public.guard_health_snapshot()`
(STABLE, SECURITY DEFINER, `SET search_path = ''`), которая отдаёт JSON:
`public_exec`, `anon_reach`, `auth_reach`, `mutable_search_path`,
`guard_audit_rows`, `guard_active`, последние 10 записей аудита. Функция
создаётся **после** установки event trigger — гард обрабатывает её на общих
основаниях (REVOKE PUBLIC + GRANT service_role), никаких исключительных
прав. Плюс явный REVOKE/GRANT как страховка. Контрольный блок (g) требует,
чтобы снимок не был доступен `anon`/`authenticated`.

ФАКТ-проверка: `snap_anon=false`, `snap_auth=false`, `snap_svc=true`,
`snap_public_grant=false`, сам снимок отдаёт
`{public_exec:0, anon_reach:0, auth_reach:3, mutable_search_path:0,
guard_audit_rows:0, guard_active:true, recent_guard_failures:[]}`.

### R3-M3 — не было периодической проверки

**Статус.** Реализуемо (ФАКТ: в БД 27 активных cron-задач, все от `postgres`;
`pg_cron` работает; счётчики читаются корректно — проверено: 0 = чисто).
Реализация вынесена за рамки миграции 180: это отдельная операционная мера,
требующая отдельного решения владельца (расписание, таблица снимков, очистка
роста аудита). Миграция 180 даёт для неё всё необходимое: снимок через
`public.guard_health_snapshot()` — внешний путь чтения, а таблица аудита —
источник истории сбоев.

### Прочее (R3-i4) — рассинхронизация шапки

Шапка миграции дополнена: упомянуты новый GRANT мониторингу, все четыре
функции гарда и fail-closed семантика.

### Проверка после раунда 6 (ФАКТ, боевая БД, откатываемые транзакции)

| Сценарий | Результат |
|---|---|
| Миграция целиком | проходит, аудит 0 записей, 4 функции гарда, evt=1 |
| Новая функция | anon=false, pub=false, svc=true, search_path задан |
| `GRANT TO PUBLIC` + `GRANT TO anon` после CREATE | `bypass_pub=false`, `bypass_anon=false` |
| `CREATE OR REPLACE` + `GRANT TO authenticated` | `keep_auth=true` (намеренный грант сохранён), pub=false |
| Снимок `guard_health_snapshot()` | anon=false, auth=false, svc=true, JSON корректный |
| Идемпотентность (двойной прогон) | без ошибок, audit=0, evt=1 |
| Откат | evt_left=0, probe_left=0, audit_tbl_left=0, other_schema_left=0; baseline без изменений (public_exec=0, anon_reach=0, mutable_sp=0, svc=112, 6 event trigger'ов, schema_migrations max=20261219180000); счётчики строк прежние |

**Итог:** R3-M1 и R3-M2 закрыты. R3-M3 вынесен за рамки миграции как
операционное решение владельца (реализуемость подтверждена).

---

# Раунд 4 — ревью финальной версии 07bdf59 (раздел ревьюера)

Независимая перепроверка финальной версии (дополняет разделы владельца "Раунд 5 — закрыт обход гарда через отдельный GRANT" и "Раунд 6 — R3-M1 и R3-M2 закрыты"). Проверенный артефакт — коммит 07bdf59.

**Дата:** 2026-12-19
**БД:** Production Supabase, ref atarmvtzvlwhkheeabeb, PostgreSQL 17.6, current_user = postgres
**Вердикт раунда 4:** **PASS_WITH_FIXES** — миграция **готова к выкатке**. Блокеров и MAJOR-находок нет; обход через GRANT перекрыт, fail-closed подтверждён эмпирически, внешний путь наблюдаемости появился. Осталось четыре MINOR: три — однострочные правки самопроверки и документации, четвёртый — про ширину ветки GRANT; ни один не влияет на безопасность и не блокирует выкатку.

Метки: **ФАКТ** — снято с боевой БД; **ВЫВОД** — оценка по коду; **ДОП.** — требует проверки в живом окружении.

## R4.1. Что закрыто (проверено на боевой БД)

| Находка | Статус | Подтверждение |
|---|---|---|
| Обход через отдельный GRANT EXECUTE ... TO PUBLIC после CREATE (дефект владельца, раунд 5) | **ЗАКРЫТО** | ФАКТ: последовательность CREATE → GRANT TO PUBLIC → GRANT TO anon → GRANT TO authenticated даёт acl = {postgres=X/postgres, service_role=X/postgres, authenticated=X/postgres}: PUBLIC снят, anon = false, намеренный authenticated-грант сохранён (auth = true). Ветка GRANT в обработчике события (…:380) вызывает сканер (…:385), который снимает PUBLIC (grantee = 0) и явный anon (grantee = OID роли) (…:174-248, …:223-236) |
| R3-M1 (MAJOR) — внешний EXCEPTION-обработчик гарда откатывал уже выполненный REVOKE | **ЗАКРЫТО** | ФАКТ: внешнего обработчика больше нет; каждый шаг изолирован (REVOKE …:294-299, GRANT …:307-312, ALTER …:320-328, детектор остаточного риска …:347-354). Эмпирика fail-closed: инъекция ошибки вне раздельных скоупов (чтение каталога) привела к тому, что ошибка прошла из гарда наружу и CREATE FUNCTION упал — транзакция прервана, функция не создана (22012 division by zero, контекст plpgsql guard_apply_one → guard_public_function_execute). Непредвиденная ошибка теперь валит DDL, а не оставляет функцию открытой |
| R3-M2 (MINOR) — внешнего пути чтения состояния гарда не было | **ЗАКРЫТО** | ФАКТ: public.guard_health_snapshot() (STABLE, SECURITY DEFINER, SET search_path = '', …:424-481) — acl = {postgres=X/postgres, service_role=X/postgres}, авторский search_path = "" не перетёрт гардом, anon = false, authenticated = false, service_role = true. JSON корректен: {public_exec: 0, anon_reach: 0, auth_reach: 5, mutable_search_path: 0, guard_audit_rows: 0, guard_active: true, recent_guard_failures: []} (auth_reach = 5 внутри транзакции: 3 намеренные функции + пробная из (d) + тестовая) |
| R3-M3 (MINOR) — периодической проверки нет | **ОСТАВЛЕНО КАК ОПЕРАЦИОННОЕ РЕШЕНИЕ** (владелец) | ФАКТ: источник данных для проверки теперь готов — снимок отдаёт счётчики; реализуемость через pg_cron подтверждена (в БД 27 активных cron-задач от postgres). См. R4.4 |
| Контрольный блок (f) — обход через GRANT перекрыт | **РАБОТАЕТ** | ФАКТ: миграция проходит целиком; (f) создаёт пробную функцию, выдаёт GRANT TO PUBLIC и TO anon и требует, чтобы оба гранта были сняты (…:593-611) — ложных срабатываний нет |
| Контрольный блок (g) — снимок закрыт от браузерных ролей | **РАБОТАЕТ** | ФАКТ: (g) …:588-591; эмпирически anon = false, authenticated = false |

## R4.2. Находки раунда 4

| # | Severity | Находка | Точка входа | Предлагаемое исправление |
|---|---|---|---|---|
| R4-M1 | MINOR | Самопроверка (b) не охватывает четвёртую функцию гарда: в списке три имени (guard_public_function_execute, guard_apply_one, guard_log_failure), guard_revoke_public_execute не проверяется, а счётчик требует ровно 3. Сама функция защищена (REVOKE …:250; ФАКТ: acl = {postgres=X/postgres}, anon/authenticated/service_role = false), но регрессия этого REVOKE осталась бы незамеченной | …:521-541 | Добавить 'guard_revoke_public_execute' в список на :525 и :539 и требовать 4 вместо 3 |
| R4-M2 | MINOR | Проверка (g) проходит вакуумно: если public.guard_health_snapshot() отсутствует, подзапрос вернёт NULL → has_function_privilege(…, NULL, …) = NULL → ветка IF не сработает; при двух перегрузках с тем же именем — ошибка "more than one row returned by a subquery used as an expression" и падение миграции | …:588-591 | Вынести OID в переменную и явно проверить v_oid IS NOT NULL перед проверкой прав |
| R4-M3 | MINOR | Шапка противоречит коду: строки 50-51 утверждают "anon/authenticated гард НЕ трогает", тогда как grant-scan снимает явный EXECUTE у anon (и PUBLIC) со всех функций public; раздел "ТРЕБОВАНИЕ К БУДУЩИМ МИГРАЦИЯМ" не предупреждает, что явный GRANT ... TO anon в public будет молча отозван | …:50-51, …:107-111 | Привести шапку в соответствие: намеренные гранты authenticated не трогаются; явные гранты anon и PUBLIC отзываются автоматически, отдельной функцией в public нельзя дать anon-доступ |
| R4-M4 | MINOR | Ветка GRANT не ограничена схемой public: любой GRANT на любую функцию в любой схеме запускает полный скан public (и сам гард на каждом CREATE делает вложенный GRANT → вложенный скан). Последствия: (а) O(N) скан на каждый грант, O(N^2) на массовый DDL; (б) намеренный GRANT ... TO anon в public будет молча отозван посторонним грантом в другой схеме | …:380, …:174-248 | Ограничить схему нельзя (у события GRANT нет схемы цели — ФАКТ владельца), поэтому скан необходим; остаётся (1) зафиксировать поведение в шапке (см. R4-M3) и (2) для массового DDL оценить вынос шага 2 (GRANT service_role) из отдельного DDL-вызова, чтобы не плодить вложенные события — либо принять текущую стоимость осознанно |
| R4-i1 | INFO | Вложенные события подтверждены: DDL внутри event trigger действительно порождает новые события ddl_command_end (ФАКТ, журнал вспомогательного триггера: CREATE FUNCTION → REVOKE FUNCTION → GRANT FUNCTION → ALTER FUNCTION). Рекурсии нет: фильтр гарда принимает только CREATE/CREPLACE FUNCTION и GRANT (…:375-380), а REVOKE/ALTER в цепочку не попадают; зацикливания не наблюдается (запрос завершается, аудит пуст) | …:375-390 | — |
| R4-i2 | INFO | Базовые значения снимка после выкатки: public_exec = 0, anon_reach = 0, auth_reach = 3 (task_full_id, send_alert_immediate, get_task_feed), mutable_search_path = 0, guard_audit_rows = 0. Порог "auth_reach = 0" дал бы ложную тревогу — базовые значения стоит зафиксировать в регламенте мониторинга | …:424-481 | — |
| R4-i3 | INFO | public.guard_health_snapshot() — новая публичная функция: попадёт в схему PostgREST/OpenAPI; при фактическом использовании потребуется перегенерация types/supabase.ts. Выполнение — только service_role (ФАКТ) | …:424-485 | — |
| R4-i4 | INFO | guard_audit растёт без ограничения; retention-задание остаётся операционным решением (снимок показывает guard_audit_rows) | …:122-135 | — |
| R4-i5 | INFO | Fail-closed меняет диагностику: непредвиденная ошибка в гарде теперь роняет DDL пользователя с plpgsql-контекстом вида onitask_private.guard_apply_one (ФАКТ из пробы). Это осознанный размен (безопаснее), но стоит упоминать в регламенте миграций | …:263-273 | — |
| R4-i6 | INFO | Диагностика шагов стала разборчивее: в аудите различаются 'REVOKE EXECUTE FROM PUBLIC failed: …', 'GRANT EXECUTE TO service_role failed: …', 'ALTER FUNCTION ... SET search_path failed: …', 'residual check failed: …' (ФАКТ, пробы раунда 3) | …:294-354 | — |

## R4.3. Матрица поведения (ФАКТ, прогон в откатываемой транзакции, 07bdf59)

| Сценарий | Результат |
|---|---|
| Новая функция в public | acl = {postgres=X/postgres, service_role=X/postgres}; anon = false, authenticated = false, PUBLIC = false; search_path = public, extensions, pg_temp |
| Функция с аргументом DEFAULT | разобрана (objid + pg_get_function_identity_arguments), исключений нет, аудит пуст, PUBLIC снят, search_path проставлен |
| Явный search_path автора | сохранён (search_path=public); у снимка сохранён авторский путь search_path="" — гард его не перетирает |
| CREATE OR REPLACE после GRANT authenticated | EXECUTE у authenticated сохранён; PUBLIC снят; anon = false |
| CREATE → GRANT TO PUBLIC → GRANT TO anon → GRANT TO authenticated | PUBLIC снят, anon снят, authenticated сохранён — обход перекрыт, намеренный грант не тронут |
| Функция в другой схеме | не тронута (acl = null, PUBLIC = true) |
| Непредвиденная ошибка вне раздельных скоупов | DDL падает, функция не создаётся (fail-closed подтверждён) |
| Четыре функции гарда | acl = {postgres=X/postgres}; anon, authenticated, service_role = false |
| public.guard_health_snapshot() | acl = {postgres=X/postgres, service_role=X/postgres}; anon = false, authenticated = false; JSON корректен, guard_active = true |
| Таблица аудита | SELECT для service_role = true, для anon = false |
| USAGE на onitask_private | anon = false, authenticated = true — без изменений |
| default ACL роли postgres в public после слоя 1 | {postgres=X/postgres, service_role=X/postgres} — anon/authenticated убраны |
| Повторный прогон частей 0-2 поверх установки | гард работает, снимок на месте и закрыт, аудит = 0, event trigger = 1, функций гарда = 4 |
| Состояние прод-базы после откатов | следов нет: event trigger'ов 6 (исходные), функций гарда 0, таблицы аудита 0, public-объектов гарда 0, пробных объектов 0; журнал миграций — 20261219180000 (миграция 180 не применена); baseline без изменений: public_exec = 0, anon_reach = 0, auth_reach = 3, функций public = 112, default ACL без изменений |

## R4.4. Остаточный риск и что нужно от владельца перед выкаткой

**Остаточный риск (без изменений с раунда 2).** ФАКТ: default ACL роли supabase_admin в public выдаёт anon=X и authenticated=X; изменить default ACL чужой роли postgres нельзя (42501 "permission denied to change default privileges"); создавать функции в public могут только postgres и supabase_admin, причём supabase_admin — суперпользователь (ACL-средства на него не действуют). Функция, созданная supabase_admin, получит PUBLIC+anon+authenticated, и гард её не закроет (нет владения). ФАКТ: сработает детектор остаточного риска → запись в guard_audit + WARNING; теперь это видно и через снимок (anon_reach > 0), а таблица аудита читается service_role.

**Оценка: для этого класса дефекта детектирование + наблюдаемость — минимально достаточны, если есть периодическая проверка.** Снимок делает её тривиальной: предлагаемая конкретная реализация (операционное решение владельца, в объём миграции не входит):

1. pg_cron-задание в БД (в репозитории cron.schedule используется в 21+ миграциях), раз в 15 минут: вызывает public.guard_health_snapshot() и складывает результат в onitask_private.guard_health (ts, snapshot json) — отдельную таблицу, чтобы не смешивать журнал сбоев со снимками; плюс отдельное cron-задание на очистку строк guard_audit старше N дней (таблица растёт).
2. Порог тревоги: public_exec = 0 и anon_reach = 0 и guard_audit_rows не растёт; auth_reach = 3 — это норма (три намеренные функции), а не тревога.
3. Правило в репозитории: функции в public создаёт только postgres (миграции/CI); SQL Editor для CREATE FUNCTION в public не используется. Для суперпользователя иной меры на уровне БД нет.

**Перед выкаткой (по приоритету).**
1. Обязательно: применить миграцию 180 к боевой БД и внести версию 20261219190000 в журнал (решение владельца; в рамках ревью не выполнялось).
2. Желательно (однострочные правки, не блокируют): R4-M1 (добавить четвёртую функцию гарда в (b)), R4-M2 (проверка существования снимка в (g)), R4-M3 (привести шапку в соответствие с фактическим поведением грантов).
3. Операционно: pg_cron-проверка по R4.4 и регламент базовых значений снимка (R4-i2).

## R4.5. Что осталось непроверенным (ДОП.)

1. **ДОП.** Прогон миграции 180 на боевой БД (запись в supabase_migrations, NOTIFY) — не выполнялся; решение владельца.
2. **ДОП.** Вызов снимка через PostgREST ключом service_role (внутри БД снимок проверен — ФАКТ; ключи в .env.local рабочего worktree — плейсхолдеры, HTTP-проверка невозможна).
3. **ДОП.** Естественное срабатывание детектора на функции, созданной именно supabase_admin — эмпирически не воспроизведено (postgres не может SET ROLE supabase_admin); поведение смоделировано через default ACL роли postgres (ФАКТ, раунд 2).
4. **ДОП.** Фильтр NOT d.in_extension в CREATE-ветке не проверен эмпирически (в public нет объектов расширений). Дополнительно: grant-scan (в отличие от CREATE-ветки) объекты расширений не различает — у события GRANT нет схемы цели; если расширение когда-либо создаст функции в public, скан снимет с них PUBLIC-EXECUTE. Риск латентный, сейчас расширений в public нет.
5. **ДОП.** Двойной прогон тела миграции в одной транзакции — не выполнялся (ограничение владельца); проверен повтор частей 0-2 поверх установки.
6. **ДОП.** Нагрузка на массовом DDL (вложенный скан на каждый CREATE — см. R4-M4) не измерялась.
7. **ДОП.** Периодическая проверка (pg_cron) не реализована — операционное решение владельца; реализуемость подтверждена (снимок отдаёт корректные счётчики, pg_cron активен).
8. **ДОП.** Перегенерация types/supabase.ts после появления public.guard_health_snapshot() — по фактическому использованию.

## R4.6. Итог раунда 4

**PASS_WITH_FIXES. Миграция 180 готова к выкатке на боевую БД.** Блокеров и MAJOR-находок нет. Функционально подтверждено на боевой БД: основной класс (PUBLIC-EXECUTE у новых функций) закрыт; обход через отдельный GRANT перекрыт; намеренные гранты authenticated не ломаются; чужие схемы и расширения не затрагиваются; USAGE на onitask_private не меняется; все четыре функции гарда и снимок недоступны извне; снимок отдаёт корректный JSON и читается service_role; непредвиденная ошибка в гарде валит DDL (fail-closed); миграция идемпотентна и не оставляет следов после отката.

Оставшиеся MINOR (R4-M1…R4-M4) — однострочные правки самопроверки и документации плюс оценка стоимости вложенного скана; на безопасность не влияют и выкатку не блокируют.

## 11. Раунд 7 — исправлены 4 MINOR финального ревью (PASS_WITH_FIXES, «готова к выкатке»)

Финальное ревью (раунд 4, артефакт `07bdf59`) подтвердило: блокеров и MAJOR нет,
миграция готова к выкатке. Осталось 4 MINOR — все исправлены.

| # | Находка | Исправление |
|---|---|---|
| R4-M1 | Самопроверка (b) охватывала 3 функции гарда; 4-я (`guard_revoke_public_execute`) не проверялась, счётчик требовал ровно 3 | В список добавлена 4-я функция, счётчик требует 4 |
| R4-M2 | Проверка (g) проходила вакуумно: если снимка нет, `has_function_privilege(…, NULL, …)` вернул бы NULL и IF не сработал бы | OID снимка вынесен в переменную, явно проверяется `v_oid IS NOT NULL`; добавлена проверка, что `service_role` EXECUTE есть |
| R4-M3 | Шапка противоречила коду: утверждала «anon/authenticated гард НЕ трогает», хотя grant-scan снимает явный грант anon | Шапка приведена в соответствие: намеренные гранты `authenticated` не трогаются, явные `anon`/`PUBLIC` отзываются автоматически |
| R4-M4 | Ветка GRANT не ограничена схемой public: GRANT на функцию в любой схеме запускает полный скан public; намеренный `GRANT … TO anon` отзывается посторонним грантом | Ограничить схемой нельзя (у события GRANT нет схемы цели, ФАКТ) — поведение и его стоимость зафиксированы в шапке явно |

Дополнительно (INFO ревью): в шапку добавлен раздел НАБЛЮДАЕМОСТЬ с базовыми
значениями снимка после выкатки: `public_exec=0`, `anon_reach=0`,
`mutable_search_path=0`, `guard_audit_rows=0`, `guard_active=true`,
**`auth_reach=3`** (три намеренные функции — порог «auth_reach=0» дал бы ложную
тревогу).

### Проверка после раунда 7 (ФАКТ, боевая БД, откатываемые транзакции)

| Сценарий | Результат |
|---|---|
| Миграция целиком | проходит, аудит 0 записей, 4 функции гарда, 1 снимок, evt=1 |
| Новая функция | anon=false, pub=false, svc=true |
| Аргумент DEFAULT | search_path = `public, extensions, pg_temp` — разобран |
| Явный search_path автора | сохранён (`search_path=public`) |
| `CREATE OR REPLACE` + `GRANT TO authenticated` | `keep_auth=true`, pub=false |
| Обход `GRANT TO PUBLIC` + `GRANT TO anon` | `bypass_pub=false`, `bypass_anon=false` |
| Чужая схема | не тронута (anon=true) |
| Снимок | anon=false, svc=true, JSON корректный, guard_active=true |
| USAGE на `onitask_private` | authenticated=true (не изменён) |
| Идемпотентность (двойной прогон) | без ошибок: acl `{postgres, service_role}`, audit=0, evt=1, 4 функции гарда, 1 снимок |
| Откат | evt_left=0, probe_left=0, audit_tbl_left=0, other_schema_left=0 |
| Прод после всех прогонов | снимок=0, функции гарда=0, таблица аудита=0, evt=0, журнал `20261219180000` (180 не применена), baseline без изменений (public_exec=0, anon_reach=0, mutable_sp=0, svc=112) |

**Итоговый вердикт: миграция готова к применению к боевой БД.** Блокеров и
MAJOR-находок нет; все MINOR закрыты и подтверждены на боевой БД.
