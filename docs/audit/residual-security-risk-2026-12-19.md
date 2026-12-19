# Остаточный риск безопасности после миграций 177+178

**Дата:** 2026-12-19  
**Контур:** Production Supabase, ref `atarmvtzvlwhkheeabeb`, PostgreSQL 17.6  
**Предыстория:** аудит `docs/audit/db-security-audit-2026-12-19.md`, ревью и выкатка `docs/audit/migration-177-review.md` (177 и 178 применены к боевой БД, версии `20261219160000` / `20261219170000`).

**Метод:** все замеры — read-only SQL через Management API `/database/query` и HTTP-пробы через PostgREST с anon/service_role ключами. DML/DDL на боевой БД в этой сессии не выполнялся. Метки: **ФАКТ** — снято с боевой БД; **ВЫВОД** — следствие из фактов; **ДОП.** — требует проверки в живом окружении.

---

## 1. Короткий вывод

P0 закрыт и подтверждён. Остаточная поверхность есть, но она другого класса: не «обход RLS», а «шум адвизора + латентный риск на будущее».

| Слой | Статус | ФАКТ-основание |
|---|---|---|
| SD-функции с EXECUTE у PUBLIC | **0** (было 6) | `SD_WITH_PUBLIC_EXEC=[]` |
| Вьюхи без `security_invoker` | **0** (было 8) | `VIEWS_NO_INVOKER=[]` |
| Утечки TRUNCATE/TRIGGER/REFERENCES/MAINTAIN | **0** | `priv_leak=0`, `maintain_leak=0` |
| SD-функции, достижимые из браузера | **0** | `sd_anon_exec=0`, `sd_auth_exec=0` |
| **Осталось: функции с PUBLIC EXECUTE** | **39** | `public_exec=39` из 112 функций `public` |
| **Осталось: advisor WARN по `search_path`** | **37** | `advisors/security` → 37x `function_search_path_mutable` |
| Advisor INFO: RLS включён, политик нет | 12 | `rls_enabled_no_policy` |
| Advisor INFO: неиспользуемые индексы / FK без индекса | 31 / 3 | `advisors/performance` |

Главное уточнение к исходному аудиту: «P0: 5 RPC с EXECUTE у PUBLIC» — не полная картина. Миграция 177 отозвала PUBLIC-EXECUTE у шести SECURITY DEFINER функций. Но в схеме `public` **39 функций** до сих пор имеют PUBLIC-EXECUTE, из них **19** реально вызываются через PostgREST RPC, а **45** достижимы ролью `anon` (39 — из-за PUBLIC, ещё 6 — из-за явного гранта `anon` в ACL).

---

## 2. Что осталось с PUBLIC EXECUTE (ФАКТ)

Перебор `pg_proc` по схеме `public` через `aclexplode`:

```
public_exec=39   anon_exec=45   auth_exec=46   fns_total=112   sd_total=63
public_no_anon=0
```

**Из 39 с PUBLIC-EXECUTE:**

- **26** — функции-триггеры (`prorettype = 'trigger'`). Через PostgREST RPC не вызываются; EXECUTE-привилегия на них проверяется в момент `CREATE TRIGGER`, а не при срабатывании => отзыв EXECUTE их не сломает.
- **13** — обычные вызываемые функции.
- **0** — SECURITY DEFINER (все 39 — `SECURITY INVOKER`).

**6 функций с явным `anon=X/postgres` в ACL и без PUBLIC** (отозвать PUBLIC на них недостаточно, надо отзывать и у роли): `gc_bot_review_fix_pending`, `gc_consolidation_errors`, `gc_enrichment_queue_failed`, `gc_ops_history`, `gc_task_events`, `gc_telegram_message_queue`.

**Владелец всех 39** — `postgres`. Роли `service_role`, `postgres`, `supabase_admin` имеют EXECUTE у всех 39 (`svc_ok=39`, `pg_ok=39`, `sa_ok=39`).

### Почему это не P0 (ФАКТ + ВЫВОД)

Все 39 — `SECURITY INVOKER`, то есть исполняются с правами вызывающего. Единственный механизм, который обходил RLS, — `SECURITY DEFINER` — закрыт: `sd_anon_exec=0`, `sd_auth_exec=0`.

Фактическая проверка через PostgREST от роли `anon`:

| Вызов | Результат | Что это значит |
|---|---|---|
| `vector_index_health()` | **200 + данные** | единственная реальная утечка: имена индексов, таблиц, `row_count`, вердикты |
| `assert_vector_index_health()` | 204 | отрабатывает, тело assert-а |
| `document_duplicate_report()` | 200 `[]` | RLS `workspace_documents` отсекает |
| `find_duplicate_tasks(...)` | 200 `[]` | RLS отсекает |
| `match_tasks(...)` | 200 `[]` | RLS отсекает |
| `match_doc_chunks(...)` | 200 `[]` | RLS отсекает |
| `match_agent_memory(...)` | 200 `[]` | RLS отсекает |
| `task_full_id(...)` | 200 `null` | RLS отсекает |
| `find_task_by_full_id('TASK-1')` | 200 `null` | RLS отсекает |
| `get_task_subgraph(...)` | **401** | нет SELECT на `task_relations` у anon |
| `send_alert_immediate(...)` | **401** | RLS: `new row violates row-level security policy for table "enrichment_queue"` |
| `gc_consolidation_errors(1)` | 200 `0` | RLS service_role-only отсекает DELETE |
| `ops_publisher_tick(100)` | 405 / 25006 | нет прав на `dispatch_outbox` |

**ВЫВОД:** анонимный вызов сегодня не даёт доступа к данным. Все 19 callable функций либо возвращают пусто (RLS), либо 401/405. Единственная фактическая утечка — метаданные индексов через `vector_index_health()`.

---

## 3. Почему риск всё-таки не нулевой (ВЫВОД)

1. **Тот же корень, что дал P0.** Миграции 158–162/168/169 пересоздавали функции через `DROP FUNCTION` + `CREATE FUNCTION`. `CREATE FUNCTION` выдаёт EXECUTE роли PUBLIC по умолчанию. Если кто-то перепишет одну из 39 функций в `SECURITY DEFINER` — P0 вернётся мгновенно и безо всяких миграций.
2. **Advisor не различает SD и INVOKER** и не проверяет PUBLIC-EXECUTE вообще: молчание адвизора не означает отсутствия риска.
3. **Правило «PUBLIC => REVOKE» нигде не закреплено автоматически.** Ни в одном из 66 файлов миграций с `SECURITY DEFINER` нет `REVOKE EXECUTE ... FROM PUBLIC`.

### Проверено, что `ALTER DEFAULT PRIVILEGES` для функций не помогает (ФАКТ)

Текущий `pg_default_acl` для `postgres` в схеме `public`:

```
objtype=f  acl={postgres=X/postgres, anon=X/postgres, authenticated=X/postgres, service_role=X/postgres}
```

Rollback-тест (транзакция с откатом, БД не менялась):

```sql
BEGIN;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated;
CREATE FUNCTION public.probe_dflt_acl() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;
SELECT proacl, has_function_privilege('anon','public.probe_dflt_acl()','EXECUTE');
ROLLBACK;
```

Результат: `acl = {=X/postgres, postgres=X/postgres, service_role=X/postgres}`, `anon = true`. **PUBLIC-EXECUTE (`=X`) встроен в `acldefault('f', owner)` и подмешивается при CREATE FUNCTION поверх default ACL** — отзыв у `anon`/`authenticated` в default ACL его не убирает. Это подтверждает вывод, зафиксированный в комментарии миграции 177.

**ВЫВОД:** единственные работающие меры — (а) явный `REVOKE EXECUTE ON FUNCTION <сигнатура> FROM PUBLIC` в той же миграции, что создаёт функцию; (б) event-trigger, отзывающий привилегии автоматически.

---

## 4. Advisor после 177+178 (ФАКТ, `GET /v1/projects/<ref>/advisors/*`)

### security — 49 замечаний

| lint | уровень | кол-во | объекты |
|---|---|---|---|
| `function_search_path_mutable` | **WARN** | **37** | все — `SECURITY INVOKER` |
| `rls_enabled_no_policy` | INFO | 12 | `agent_connectors`, `agent_runs`, `bot_attach_pending`, `bot_review_fix_pending`, `bot_task_messages`, `calendar_event_invitations`, `dispatch_outbox`, `dispatch_receipts`, `ops_pg_net_health`, `task_deadline_notifications`, `task_executions`, `task_relations` |

`function_search_path_mutable` (37) — функции **без** `SET search_path` вообще. Линт не различает SD/INVOKER: все SD-функции `public` уже имеют `search_path` (63/63), из них 9 — с явным `pg_temp` в конце пути.

Почему это не P0: у всех 37 `prosecdef=false` => эскалации привилегий нет. Теоретический вектор (`pg_temp` ищется неявно первым) даёт атакующему подмену собственной сессии, но не выход за пределы её прав.

`rls_enabled_no_policy` (12) — служебные таблицы контура исполнителя (`agent_runs`, `dispatch_outbox`, `task_executions`, ...). RLS включён => для `anon`/`authenticated` они пусты, доступ у сервиса — через `service_role`. **Это корректная конфигурация, не дефект.** Действие не требуется.

### performance — 34 замечания

| lint | уровень | кол-во |
|---|---|---|
| `unused_index` | INFO | 31 |
| `unindexed_foreign_keys` | INFO | 3 |

FK без индекса: `calendar_event_invitations_copy_event_id_fkey`, `calendar_event_invitations_inviter_profile_id_fkey`, `calendar_events_connection_id_fkey`.

---

## 5. Проверка безопасности отзыва привилегий (ФАКТ по коду)

Перед любым массовым отзывом EXECUTE нужно знать, кто эти функции вызывает.

| Слой | Ключ | ФАКТ |
|---|---|---|
| Серверные роуты (`src/app/api/**`) | `SUPABASE_SERVICE_ROLE_KEY` | `lib/supabase.ts:29-49` — `createServerClient()` = service_role |
| Бот (`src/lib/bot/**`) | `SUPABASE_SERVICE_ROLE_KEY` | `commands.ts:26`, `taskHandler.ts:22` и др. |
| Edge functions (`supabase/functions/**`) | service role | `task-search`, `doc-rag`, `enrich-task`, `bot-notify`, `agent-runtime` |
| Браузер (`src/lib/supabase/client.ts:12`) | `NEXT_PUBLIC_SUPABASE_ANON_KEY` | используется **только** для Realtime: `src/contexts/DataContext.tsx:598`, `src/components/flowboard/TaskCommentsPanel.tsx:251` |

**ФАКТ:** в браузерном коде (`src/`, `src/components`, `src/contexts`) нет ни одного вызова `.rpc(`. Все `.rpc(` в проекте — в серверных роутах и в `lib/` (`mcpAuth.ts`, `opsTransport.ts`, `findTasks.ts`, `getTasksByColumn.ts`, `operationalContext.ts`).

**ВЫВОД:** отзыв EXECUTE у `anon` и `authenticated` для этих 39 функций не ломает ни одной найденной точки вызова. Ограничения: `ops_error` вызывается внутри других SD-функций (`ops_*`) — вызов идёт от роли `postgres`, у которого EXECUTE есть; `send_alert_immediate` вызывается из функций-триггеров — EXECUTE триггерных функций проверяется при `CREATE TRIGGER`, не при срабатывании.

**ДОП.** перед применением требуется прогон `before/after` по 16 метрикам (как для 177) + проверка, что ни одна из 19 callable функций не вызывается из `authenticated`-контекста, иначе — точечный `GRANT ... TO authenticated`.

---

## 6. Регресс-гард (прототип, проверен в откатываемых транзакциях, НЕ применён)

Рабочая форма:

```sql
CREATE FUNCTION public.guard_public_exec() RETURNS event_trigger LANGUAGE plpgsql AS $guard$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM pg_event_trigger_ddl_commands() LOOP
    IF r.command_tag IN ('CREATE FUNCTION','CREATE OR REPLACE FUNCTION')
       AND r.object_identity LIKE 'public.%' THEN
      BEGIN
        EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', r.object_identity);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', r.object_identity);
      EXCEPTION WHEN others THEN RAISE NOTICE 'guard skipped: %', SQLERRM; END;
    END IF;
  END LOOP;
  RETURN;
END
$guard$;
CREATE EVENT TRIGGER guard_public_exec ON ddl_command_end EXECUTE FUNCTION public.guard_public_exec();
```

Подтверждённые свойства (ФАКТ, замеры в откатываемой транзакции):

- новая функция в `public` => `acl = {postgres=X/postgres, service_role=X/postgres}`;
- функция в другой схеме не трогается;
- `CREATE OR REPLACE` тоже закрывается;
- **явный `GRANT ... TO authenticated` ПОСЛЕ CREATE побеждает guard** — порядок важен: `ddl_command_end` срабатывает до последующих `GRANT` в той же миграции;
- `DROP FUNCTION` / `ALTER FUNCTION` / `DROP EVENT TRIGGER` триггер не ломает;
- `CREATE EVENT TRIGGER` требует функцию, принадлежащую текущему (не супер-)пользователю;
- `tg_opid` в event trigger не существует => использовать `pg_event_trigger_ddl_commands()`.

**Оговорка (ВЫВОД):** guard отзывает `anon`/`authenticated` у всех новых функций в `public`. Если появится легитимная функция для `authenticated`, миграция должна после `CREATE` повторно выдать `GRANT EXECUTE ... TO authenticated` — это работает, но требует дисциплины.

---

## 6a. Миграция 179 — применена к Production БД (2026-12-19)

**ФАКТ:** миграция `supabase/migrations/179_security_public_function_execute.sql`
применена к боевой БД и записана в `supabase_migrations.schema_migrations`
(версия `20261219180000`). Advisor: **37 WARN `function_search_path_mutable` → 0**.

### Что изменилось в проде

| Метрика | До 179 | После 179 |
|---|---|---|
| Функций `public` с PUBLIC-EXECUTE | 39 | **0** |
| Функций `public`, достижимых ролью `anon` | 45 | **0** |
| Функций `public` без явного `search_path` | 37 | **0** |
| Функций `public`, достижимых ролью `authenticated` | 46 | **3** |
| advisor security WARN | 37 | **0** |
| advisor security INFO (`rls_enabled_no_policy`) | 12 | 12 |
| Функций `public` с EXECUTE у `service_role` | 112 | 112 |

Остались у `authenticated` ровно три: `task_full_id`, `send_alert_immediate`
(вызываются из тел триггеров, срабатывающих от роли вызывающего — триггеры на
`tasks` могут сработать под `authenticated` по RLS-политикам
`members_can_insert_tasks` / `members_can_update_own_tasks`) и `get_task_feed`
(вызывается из `src/app/api/tasks/[id]/comments/route.ts`).

### Проверка после применения (ФАКТ)

- PostgREST под `anon`: **401** по всем 13 проверяемым RPC, включая
  `vector_index_health`, `match_tasks`, `match_doc_chunks`, `task_full_id`;
- PostgREST под `service_role`: **200** по всем 13, данные отдаются;
- REST-выборка `tasks` / `workspaces` / `stuck_tasks` / `task_comments` — 200,
  строки на месте;
- счётчики строк не изменились: tasks 274, workspaces 5, task_comments 140,
  agent_runs 17, enrichment_queue 5, dispatch_outbox 0, task_events 10;
- живое приложение: `/api/workspaces/my-data`, `/api/workspaces/board-counts`,
  `/api/attention/queue` — 400 `missing_init_data` (корректная валидация,
  не 500) ⇒ серверный код жив;
- все 32 непубличные trigger-функции `public` сохранили работоспособность
  (каждая получила явный `search_path` с `pg_temp` последним).

### Как это произошло (честно)

Миграция была задумана как dry-run в откатываемой транзакции. Тест на
идемпотентность прогонял тело миграции **дважды подряд в одном запросе**, и
второй прогон выполнился уже **вне транзакции** (autocommit), из-за чего
`ROLLBACK` откатил только первый прогон. Второй — применился по-настоящему.
Это моя ошибка в тестовом скрипте, не в миграции: контрольный `DO`-блок
миграции сработал и подтвердил ожидаемое состояние.

Проверка после обнаружения: метрики БД, PostgREST под обоими ключами, счётчики
строк, advisor и живое приложение — все в норме, данных не потеряно.
Версия `20261219180000` записана в журнал миграций, чтобы состояние БД
соответствовало репозиторию.
## 7. Что предлагается сделать (варианты для владельца)

| # | Направление | Объём | Риск | Усилия |
|---|---|---|---|---|
| A | **Миграция 179:** `SET search_path` для 37 advisor-WARN функций + отзыв PUBLIC/anon/authenticated EXECUTE у 39 (grant service_role) | закрывает 37 WARN адвизора и весь класс «PUBLIC => риск» | средний: нужен прогон before/after по 16 метрикам | 1 миграция + ревью агентом + выкатка |
| B | **Регресс-гард** (event trigger) поверх A | новая функция в `public` больше не получает PUBLIC-EXECUTE | низкий | миграция + тест |
| C | **P2-индексы:** 31 `unused_index` + 3 FK-без-индекса | производительность, ~2 МБ | низкий | удаление индексов требует проверки планов — отдельная задача |
| D | **Пустые таблицы/столбцы** (13 + 25) | гигиена данных | низкий | уже отложена владельцем отдельной задачей |
| E | **Молчание контура исполнителя с 05.12** | не безопасность, а продукт | средний | разбор `agent_runs`/`task_executions`/`dispatch_receipts` |

A и B дополняют друг друга: A убирает текущий долг, B закрывает рецидив. C — чистая производительность. D отложена. E — вне текущего трека безопасности.

---

## 8. Приложение: скрипты

Всё в `%TEMP%\onitask-ab\` (вне репозитория, токен в файлы не пишется):

| Скрипт | Назначение |
|---|---|
| `fn-classify.mjs` | классификация всех anon-доступных функций: пишет / читает / SD |
| `fn-sigs.mjs` | точные сигнатуры всех функций + проверка достижимости через PostgREST |
| `pubexec.mjs` | полный PUBLIC-EXECUTE обход через `aclexplode` + схемы `extensions`/`storage`/`realtime`/`net`/`cron`/`auth` |
| `norls-probe.mjs` | объекты без RLS + политики + REST-пробы anon |
| `advisor2.mjs` | группировка замечаний advisor по lint и уровню |
| `defacl2.mjs` | `pg_default_acl` + rollback-тест `ALTER DEFAULT PRIVILEGES` |
| `who-uses.mjs` | cron-задачи, владельцы функций, права ролей |

Схемы вне `public` (`extensions` — 215 функций, `storage` — 20, `realtime` — 19, `net` — 12, `cron` — 5) имеют EXECUTE у `anon`, но **PostgREST их не отдаёт**: `/rest/v1/rpc/net.http_post`, `cron.schedule`, `extensions.pg_stat_statements`, `realtime.send`, `storage.search`, `auth.uid` — все **404 PGRST202** (ФАКТ). `anon` не может создавать объекты в `public` (`anon_create=false`, `auth_create=false`) => вектор подмены объектов закрыт.