# Ревью миграции 177 (P0+P1) — Production БД Onitask

**Дата:** 2026-12-19  
**Миграция:** `supabase/migrations/177_security_hardening_p0_p1.sql`  
**БД:** Production Supabase, ref `atarmvtzvlwhkheeabeb`, PostgreSQL 17.6 (server_version_num=170006), current_user = postgres  
**Основание:** отчёт `docs/audit/db-security-audit-2026-12-19.md`

## Методика

Все проверки на боевой БД выполнялись **только на чтение** либо в транзакции с `ROLLBACK`. Ни одного изменения, оставшегося в БД, не было сделано до момента применения миграции. Проверки:

1. `BEGIN; <миграция>; <проверки>; ROLLBACK;` — прогон всей миграции целиком, включая контрольный `DO`-блок с `RAISE EXCEPTION`.
2. Функциональные вызовы всех пяти целевых RPC внутри транзакции.
3. Чтение всех 8 переведённых вьюх внутри транзакции.
4. `set local role anon` + попытка вызова — ожидаемая ошибка 42501.
5. Сравнение поведения до/после по 16 метрикам (`before-after.mjs`).
6. Идемпотентность — двойной прогон миграции в одной транзакции.
7. Целевые пробы по привилегиям (`aclexplode`, `has_table_privilege`, `has_function_privilege`, `pg_default_acl`) — на выявление дефектов, которые обычный smoke-тест не ловит.

Метки: **ФАКТ** — снято с боевой БД; **ВЫВОД** — оценка по коду; **ДОП.** — требует проверки в живом окружении.

---

## 1. Что было исправлено в ходе ревью

### 1.1 Найдена шестая функция с EXECUTE у PUBLIC — пропущена в исходной версии

**ФАКТ.** В исходной миграции было 5 целевых функций. Перебор `pg_proc` с `aclexplode` по `grantee = 0` (это PUBLIC) показал, что таких SECURITY DEFINER функций в `public` **шесть**:

| Функция | SD | Роль в запросе |
|---|---|---|
| `agent_find_tasks` | да | чтение задач |
| `agent_list_tasks_by_column` | да | чтение задач |
| `check_and_decrement_quota` | да | квота |
| `search_tasks_lexical` | да | поиск |
| `search_tasks_semantic` | да | векторный поиск |
| `trg_cancel_calendar_reminder` | да | триггер на `calendar_events` AFTER DELETE |

Шестая — триггерная функция. Через `/rest/v1/rpc/` она недоступна (триггерную функцию нельзя вызвать как SELECT), но это тот же класс дефекта. Отзыв EXECUTE у неё безопасен: привилегия проверяется при `CREATE TRIGGER`, а не при выполнении.

Контроль: остальные 57 SECURITY DEFINER функций `public` уже не имеют EXECUTE у `anon` — то есть список из шести функций полный.

### 1.2 `MAINTAIN` не отзывался — найдено в ходе ревью, исправлено

**ФАКТ (дефект).** В DO-блоке части 4 объекты отбирались по условию `has_table_privilege(... 'REFERENCES'/'TRIGGER'/'TRUNCATE')`, а `REVOKE MAINTAIN` выполнялся внутри того же цикла. Но после явных REVOKE из части 4 у четырёх таблиц (`agent_tool_usage`, `attention_item_state`, `calendar_event_invitations`, `mcp_idempotency_keys`) эти три привилегии уже сняты — объекты переставали попадать в выборку. Прогон всей миграции в транзакции показал: `has_table_privilege('anon', <oid>, 'MAINTAIN')` = **true** минимум на 21 таблице `public` (`agent_events`, `agent_memory`, `agent_tool_usage`, `assignment_history`, `attention_item_state`, `bot_task_drafts`, `calendar_connections`, `calendar_event_invitations`, `calendar_events`, `consolidation_errors`, `enrichment_queue`, `invite_links`, `mcp_agent_keys`, `mcp_idempotency_keys`, `profiles`, `sprints`, `task_attachments`, `task_column_history`, `task_comments`, `task_enrichments` и далее).

Итог до правки: `maintain_leak = 32`.

**ФАКТ (исправление).** `MAINTAIN` добавлен в условие отбора DO-блока для обеих ролей и в контрольную проверку (f). После правки прогон всей миграции даёт `maintain_leak = 0`. `REVOKE MAINTAIN ON TABLE public.X FROM anon, authenticated` поддерживается (PG15+; в БД 17.6), привилегия — табличная, вьюхи её не имеют, поэтому ветка `relkind IN ('r','p','f')`.

### 1.3 `ALTER DEFAULT PRIVILEGES ... REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC` не работает

**ФАКТ (дефект).** Комментарий в исходной версии утверждал, что эта команда закрывает рецидив: «REVOKE в default ACL применяется только к НОВЫМ функциям». Проверка на боевой БД это опровергает.

Прогон 1 — отзыв PUBLIC в схеме `public`:

```sql
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
CREATE FUNCTION public.probe_x() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;
-- proacl = {=X/postgres,postgres=X/postgres,anon=X/postgres,authenticated=X/postgres,service_role=X/postgres}
-- has_function_privilege('anon','public.probe_x()','EXECUTE') = true
```

Прогон 2 — отзыв у `anon`/`authenticated` + грант `service_role` в default ACL:

```sql
-- pg_default_acl для (public, postgres, 'f') = {postgres=X/postgres,service_role=X/postgres}
-- но у новой функции всё равно появляется =X/postgres, и anon_exec = true
```

Прогон 3 — свежая схема `probe_schema5`: та же картина, `=X/postgres` появляется несмотря ни на что.

**Причина.** `acldefault('f', owner)` = `{owner=X/owner, =X/owner}` — PUBLIC-EXECUTE встроен в базовый дефолт. Запись `pg_default_acl` для (`public`, `postgres`, `'f'`) сейчас равна `{postgres=X/postgres,anon=X/postgres,authenticated=X/postgres,service_role=X/postgres}` — явной записи PUBLIC (`=X`) в ней нет, и REVOKE FROM PUBLIC её не создаёт; базовый PUBLIC-EXECUTE подмешивается при CREATE FUNCTION поверх default ACL.

**Что реально работает (ФАКТ).**

- Явный `REVOKE EXECUTE ON FUNCTION <сигнатура> FROM PUBLIC` — применён ко всем шести SD-функциям, это и есть основная защита.
- `ALTER DEFAULT PRIVILEGES ... REVOKE TRUNCATE, TRIGGER, REFERENCES, MAINTAIN ON TABLES FROM anon, authenticated` — **работает** для новых таблиц: у таблицы, созданной после команды, все четыре привилегии у `anon` = false (проверено в отдельной схеме).
- Для новых функций единственная работающая мера — явный `REVOKE EXECUTE ON FUNCTION ... FROM PUBLIC` в той же миграции, что создаёт функцию. Чтобы это не зависело от дисциплины автора, нужна проверка в CI (регекс по `CREATE FUNCTION` без последующего `REVOKE`) — это отдельная задача, здесь только зафиксирована.

В миграции блок переписан: неработающая команда для функций заменена на рабочую для таблиц, а комментарий приводит измеренное поведение вместо неверного утверждения.

---

## 2. Проверки безопасности

### 2.1 Анонимный доступ к RPC

**ФАКТ.** После миграции `set local role anon; select public.agent_find_tasks(...)` → `ERROR: 42501: permission denied for function agent_find_tasks`. Контрольный блок (b) миграции проверяет отсутствие EXECUTE у `anon`/`authenticated` у всех пяти целевых функций и поднимает исключение, если привилегия осталась.

**ФАКТ.** Остаточные не-SD функции с PUBLIC EXECUTE под `anon` закрываются RLS:

| Вызов под `anon` | Результат |
|---|---|
| `find_task_by_full_id('WHNT-1')` | `null` |
| `match_tasks(...)` | 0 строк |
| `task_full_id(...)` | `null` |
| `get_task_subgraph(...)` | `42501 permission denied for table task_relations` |
| `send_alert_immediate(...)` | `42501 RLS violation` на `enrichment_queue` |

То есть пять целевых RPC — полный список эксплуатируемых.

### 2.2 Приложение не сломается

**ФАКТ (по коду).** Браузерный клиент (`src/lib/supabase/client.ts` → `createBrowserClient` с `NEXT_PUBLIC_SUPABASE_ANON_KEY`) используется **только** для Realtime: `src/lib/realtime/tasks.ts`, `src/contexts/DataContext.tsx:598`, `src/components/flowboard/TaskCommentsPanel.tsx:251`. Ни одного `.rpc(...)` из браузера в репозитории нет. `anySupabase` во всех местах — каст server-клиента (service_role), а не отдельный anon-клиент. Все пять целевых RPC вызываются из server-side кода с ключом service_role.

**ФАКТ (боевая БД).** У `anon` нет CREATE на схеме `public` (`has_schema_privilege('anon','public','CREATE')` = false), USAGE = true. Подменить таблицу или функцию через CREATE в `public` аноним не может. Риск подмены через `pg_temp` остаётся теоретическим (роль TEMP на базе = `Tc/postgres`), поэтому `pg_temp` явно ставится в конец `search_path`.

### 2.3 Регрессии

**ФАКТ.** Сравнение до/после по 16 метрикам — `DIFF_COUNT=0`:

```
find_tasks 1→1, find_tasks_all_ws 0→0, list_by_column_b 2→2, list_by_column_c 3→3,
lexical 1→1, semantic 2→2, quota_ok yes→yes,
stuck 1→1, bottleneck 1→1, attention 13→13, review 0→0, orphan 0→0,
stale 0→0, overload 0→0, waiting 0→0, pending_esc 0→0, tasks_total 274→274
```

Функциональные вызовы после миграции внутри транзакции: `find_tasks=3`, `list_by_column=0`, `lexical=3`, `semantic=5`, `quota=1`. Все 8 вьюх читаемы (`stuck_tasks=1`, `bottleneck_columns=1`, `attention_risk_pulse=13`, остальные 0). `service_role` сохранил EXECUTE на всех 112 функциях `public` (`svc_missing = 0`).

Идемпотентность: двойной прогон миграции в одной транзакции — без ошибок.

### 2.4 Ключевые метрики до/после

| Метрика | До | После (в транзакции) |
|---|---|---|
| SD-функции с EXECUTE у PUBLIC | 6 | 0 |
| Функции без EXECUTE у service_role | 0 | 0 |
| Вьюхи без `security_invoker=true` | 8 | 0 |
| Объекты с утечкой TRUNCATE/TRIGGER/REFERENCES | 15 | 0 |
| Таблицы с утечкой MAINTAIN | 32 | 0 |
| INSERT-политики `workspaces` | 3 | 2 |

---

## 3. Открытые пункты

**ДОП. 1 — рецидив на новых функциях.** `ALTER DEFAULT PRIVILEGES` не помогает (см. 1.3). Единственная работающая мера — явный `REVOKE EXECUTE ON FUNCTION ... FROM PUBLIC` в каждой миграции, создающей функцию. Стоит завести CI-проверку. Не входит в P0+P1.

**ДОП. 2 — P2-объём отложен по решению владельца:** `search_path` у остальных 60 SD-функций (без `pg_temp`), чистка 39 неиспользуемых индексов (2,0 МБ из 13,6 МБ; `idx_tasks_embedding` 1,2 МБ и `idx_tasks_fts` 200 КБ — под vector/FTS-поиск, не трогать), 3 FK без индекса (`calendar_event_invitations.copy_event_id`, `calendar_event_invitations.inviter_profile_id`, `calendar_events.connection_id`).

**ДОП. 3 — пустые таблицы и пустые колонки** — отдельная задача позже (решение владельца). Подробности в `docs/audit/db-security-audit-2026-12-19.md`.

**ДОП. 4 — `trg_cancel_calendar_reminder`.** Отзыв EXECUTE у триггерной функции безопасен (привилегия проверяется при `CREATE TRIGGER`). Проверка на живом окружении после применения: убедиться, что удаление события календаря по-прежнему отменяет напоминание.

---

### 3.1 Миграция 178 — регрессия, найденная при применении 177

**ФАКТ.** 177 переводит вьюхи в режим `security_invoker = true`. Побочный эффект:
вьюха теперь требует, чтобы **вызывающий** имел привилегии на базовые таблицы,
а не только на саму вьюху.

После применения 177 проверка через PostgREST под ключом `service_role` дала:
```
VIEW bottleneck_columns => 403 {code: 42501, message: permission denied for table columns}
```

Причина: `public.bottleneck_columns` читает `tracker.columns`, а у `service_role`
нет привилегии SELECT на эту таблицу — **единственный** объект в `public`/`tracker`
без SELECT у `service_role`. До 177 вьюха выполнялась от имени владельца
(`postgres`) и обходила проверку привилегий, поэтому проблема не проявлялась.

Полная карта зависимостей всех вьюх `public` (`pg_rewrite` → `pg_depend`) даёт
ровно одну проблемную пару: `bottleneck_columns → tracker.columns`. Остальные 11
вьюх читаются под `service_role` без ошибок.

**ФИКС — миграция 178** (`supabase/migrations/178_view_security_invoker_grants.sql`):
`GRANT SELECT ON TABLE tracker.columns TO service_role;`

`anon` и `authenticated` SELECT на `tracker.columns` **не** получают:
- у `anon` нет USAGE на схеме `tracker` и нет SELECT — доступ закрыт;
- у `authenticated` тоже нет USAGE/SELECT. Выдать его = расширить поверхность и
  вернуть видимость содержимого `tracker.columns` через вьюху, чьи RLS-политики
  не применялись, пока вьюха работала от имени владельца. До 177 `authenticated`
  читал эту вьюху как `postgres` — видел колонки **чужих** воркспейсов (тот же P0);
- `service_role` имеет `rolbypassrls = true` и USAGE на схеме `tracker`, поэтому
  grant даёт ровно то, что было до 177: серверный код читает вьюху без
  ограничений по RLS, анонимный доступ закрыт.

Приложение `bottleneck_columns` не читает (в репозитории она встречается только в
`types/supabase.ts` и в текстах миграций), но таблица доступна через PostgREST —
регрессия устранена.

**Проверки 178:** dry-run в откатываемой транзакции — без ошибок; негативный тест
(без GRANT) — контрольный блок корректно поднимает исключение; двойной прогон —
идемпотентно. После применения: `bottleneck_columns` под `service_role` → 200 с
данными, под `anon` → 401.

---

## 4. Итог

Миграция проходит dry-run без ошибок, контрольные блоки (a)–(g) отрабатывают корректно, регрессий по 16 метрикам нет, идемпотентна. Найденные в ходе ревью дефекты (`MAINTAIN`, неработающий `ALTER DEFAULT PRIVILEGES` для функций) устранены и перепроверены на боевой БД.

**Вердикт: миграция 177 готова к применению к Production БД.**

---

## 5. Факт применения (2026-12-19)

**ФАКТ.** Миграции 177 и 178 применены к Production БД (ref `atarmvtzvlwhkheeabeb`):

| Миграция | Версия в `schema_migrations` | Состояние |
|---|---|---|
| 177_security_hardening_p0_p1 | 20261219160000 | применена |
| 178_view_security_invoker_grants | 20261219170000 | применена |

Финальные метрики Production БД после применения (снято напрямую):

| Метрика | Было | Стало |
|---|---|---|
| SD-функции с EXECUTE у PUBLIC | 6 | **0** |
| Функции без EXECUTE у service_role | 0 | **0** |
| Вьюхи без `security_invoker=true` | 8 | **0** |
| Объекты с утечкой TRUNCATE/TRIGGER/REFERENCES | 15 | **0** |
| Таблицы с утечкой MAINTAIN | 32 | **0** |
| INSERT-политики `workspaces` | 3 | **2** |

Проверка через PostgREST после применения:

- **anon** — все 5 целевых RPC дают `401 {code: 42501, permission denied for function ...}`;
  вьюхи отдают пустые массивы или 401; таблица `tasks` — пустой массив. Ни одной
  строки чужих воркспейсов аноним не получает.
- **service_role** — все 5 RPC работают (200 с данными), все 8 вьюх читаются,
  таблицы `tasks` и `workspaces` отдают данные.
- Живое приложение: `/flowboard` → 200, API `board-counts` и `my-data` отвечают
  корректной валидацией (`400 missing_init_data` без Telegram init data), а не 500 —
  серверный код жив.

Записи в журнале миграций: `schema_migrations` содержит обе версии.

