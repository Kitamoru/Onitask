# Аудит БД Onitask: безопасность, пустые таблицы и пустые колонки (2026-12-19)

**Проект:** `atarmvtzvlwhkheeabeb` (eu-west-1, Postgres 17.6.1)
**Метод:** Supabase Management API `/v1/projects/<ref>/database/query` (только чтение + транзакции с `ROLLBACK`), каталоги `pg_class/pg_policy/pg_policies/pg_proc/pg_stat_user_indexes/pg_cron`, прямое обращение к PostgREST `atarmvtzvlwhkheeabeb.supabase.co` клиентом с ролью `anon` (ключ получен из `/v1/projects/<ref>/api-keys`, в файлы не писался).
**Ограничения:** адвизор Supabase через Management API недоступен (`404` на `/database/advisors`, `/advisors`, `/lint`) ⇒ замечания адвизора **воспроизведены вручную** теми же правилами (RLS, `security_invoker`, `search_path`, grants, индексы, FK). Токен Management API в репозиторий не попадал.

Пометки: **ФАКТ** — прочитано кодом или снято с боевой БД; **ВЫВОД** — расчёт/сопоставление; **ДОП.** — требует проверки в живом окружении.

---

## 1. Сводка по объектам

| Объект | Всего | Замечания |
|---|---|---|
| Таблицы `public` | 43 | 13 пустых, 25 столбцов «всегда NULL», 39 неиспользуемых индексов, 3 FK без индекса |
| Вьюхи `public` | 12 | **8 без `security_invoker=true`** → обход RLS |
| Функции `public` | ~120 | **5 SECURITY DEFINER доступны `anon`** и читают чужие воркспейсы; 60 с мутабельным `search_path` |
| Политики RLS | 66 | 1 таблица с 3 permissive-политиками INSERT (`workspaces`) |
| Гранты | 42 таблицы × `anon`+`authenticated` | полный набор привилегий; у 4 таблиц есть `TRUNCATE` (RLS его не покрывает) |

---

## 2. P0 — анонимный клиент читает задачи ЧУЖИХ воркспейсов

**ФАКТ (БД).** Пять функций: `SECURITY DEFINER` + `EXECUTE` у `public/anon` + `search_path='public'` (без `pg_temp`):

| Функция | `search_path` | Что отдаёт | anon EXECUTE |
|---|---|---|---|
| `agent_find_tasks(uuid,text,bool,int,jsonb,text)` | `public` | задачи любого workspace по подстроке | да |
| `agent_list_tasks_by_column(uuid,text,uuid,bool,int,jsonb,bool)` | `public` | задачи любой колонки любого workspace | да |
| `search_tasks_lexical(uuid[],text,int)` | `public, extensions` | полнотекстовый поиск по задачам | да |
| `search_tasks_semantic(vector,uuid[],int,float8)` | `public, extensions` | семантический поиск по векторам | да |
| `check_and_decrement_quota(uuid,text,int,text)` | `public` | состояние квоты чужого workspace | да |

**ФАКТ (прод, HTTP).** Анонимный клиент (без сессии, только публичный `anon`-ключ):

```
POST /rest/v1/rpc/agent_find_tasks  {p_workspace_id: 8ae98bcd-…}  → 200
  {"tasks":[{"id":"63127753-…","title":"Присоединиться к команде Onitask по инвайт-ссылке","full_id":"WHNT-1","column":"backlog", …}]}

POST /rest/v1/rpc/agent_list_tasks_by_column {p_workspace_id: 89e8c4bf-…, p_column:"backlog"} → 200
  {"tasks":[{"id":"9c829f28-…","title":"Провести проверку договоров, подписей и оплат после отпуска","full_id":"CIRK-3","assigned_to":"66243def-…", …}]}

POST /rest/v1/rpc/search_tasks_lexical {p_workspace_ids:["8ae98bcd-…"], p_query:"a"} → 200
POST /rest/v1/rpc/check_and_decrement_quota {p_workspace_id: "8ae98bcd-…"} → 200  {"used":0,"max":100,…}
```

То есть без авторизации читаются `title`, `full_id`, `assigned_to`, колонка и метаданные задач **чужих** рабочих пространств (в проекте их 5: «White night», «Администрация», «Булатово», «ОниДизайн», «Онитаск»).

**ВЫВОД — корень.** Двойной:
1. В Postgres `EXECUTE` на функцию по умолчанию выдан роли `PUBLIC`. Миграции `158`, `159`, `161`, `162`, `168`, `160` грантят `TO service_role`, но **ни одна миграция не делает `REVOKE EXECUTE … FROM PUBLIC`** ⇒ `PUBLIC` сохранился. Сверх того `161`/`162`/`160` пересоздают функцию через `DROP FUNCTION` + `CREATE FUNCTION` (сигнатура менялась) ⇒ грант `service_role` терялся и оставался только дефолтный `PUBLIC`.
2. `search_path='public'` **без явного `pg_temp`** ⇒ в PostgreSQL временная схема неявно ищется **первой**. У роли `anon` есть `TEMP` на базе (`datacl = Tc/postgres` ⇒ `TEMP` выдан `PUBLIC`), значит аноним способен создать временный объект с тем же именем и подменить таблицу внутри `SECURITY DEFINER`-функции. Эксплуатацию подмены я **не проверял** (ДОП.), но конфигурация классическая.

**ФАКТ (эталон рядом).** Новые функции в этом же проекте сделаны правильно: `get_workspace_core`, `get_board_counts_bundle`, `get_workspace_metrics`, `is_workspace_admin`, `get_my_workspace_ids` и др. — `search_path = ''` (пусто), грант только `service_role`.

**Фикс (миграция).** Для каждой из пяти: `REVOKE EXECUTE … FROM PUBLIC;` + `GRANT EXECUTE … TO service_role;` + `SET search_path = ''` (с переписыванием тел на полностью квалифицированные имена) либо `pg_catalog, public`.

---

## 3. P0 — вьюхи без `security_invoker` (обход RLS при чтении)

**ФАКТ (БД).** Владелец 12 вьюх — `postgres`; `security_invoker=true` стоит только у 4: `duplicate_tasks`, `handoff_chain`, `pending_escalations`, `velocity_drop`. **Без него 8:**

`attention_risk_pulse`, `bottleneck_columns`, `orphan_blockers`, `overloaded_workers`, `review_backlog`, `stale_blocked`, `stuck_tasks`, `waiting_agent_tasks`.

Вьюха без `security_invoker` выполняется с правами владельца (`postgres` ⇒ мимо RLS базовых таблиц).

**ФАКТ (прод, HTTP, аноним).**

```
GET /rest/v1/bottleneck_columns    → 200 [{"workspace_id":"ed93e8c5-…","column_name":"backlog","wip_limit":15,"task_count":46,"severity":"critical"}]
GET /rest/v1/stuck_tasks           → 200 [{"id":"0fef3b3b-…","title":"Организовать закупку и монтаж рулонного резинового покрытия…","assigned_to":"66243def-…","assignee_name":"KIT_circus", …}]
GET /rest/v1/attention_risk_pulse  → 206 [{"worker_id":"052c892e-…","display_name":"kitamoru","workspace_id":"8ae98bcd-…","active_tasks":0,…}]
```

Для контраста: 4 вьюхи **с** `security_invoker=true` на тот же анонимный запрос вернули `[]` — RLS отработал штатно.

**ВЫВОД — корень.** Вьюхи созданы в `001_init.sql` (строки 1222, 1307, 1322, 1352, 1384, 1402, 1410, 1448, 1461, 1476, 1499) и пересозданы в `140_subtask_read_filters_part1.sql`, `141_subtask_read_filters_part2.sql`, `167_agent_waits_pickup.sql` — **все без `security_invoker`**. Поиск `security_invoker`/`ALTER VIEW` по всему репозиторию даёт **0 совпадений** ⇒ 4 «правильные» вьюхи поправлены вручную через Dashboard, а не миграцией. **ВЫВОД:** любая будущая миграция с `CREATE OR REPLACE VIEW` по этим 8 вьюхам сбросит флаг (у `CREATE OR REPLACE` атрибуты представления сбрасываются до создания) — защита держалась только на ручной настройке дашборда.

**Фикс.** `ALTER VIEW public.<name> SET (security_invoker = true);` для 8 вьюх + зафиксировать в миграции, чтобы не потерялось.

---

## 4. P1 — `anon` может `TRUNCATE` 4 таблицы (RLS не защищает TRUNCATE)

**ФАКТ.** Дефолтные гранты Supabase дали `anon`/`authenticated` полный набор привилегий на 42 таблицы (`SELECT/INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER`). Фактически `TRUNCATE` есть у: `agent_tool_usage`, `attention_item_state`, `calendar_event_invitations`, `mcp_idempotency_keys`.

**ФАКТ (прод, транзакция с откатом).** `set local role anon; truncate public.agent_tool_usage;` — **проходит** (для `task_comments` — `permission denied`, гранта нет). Т.е. аноним может очистить журнал вызовов агента, состояние очереди внимания, приглашения в календарь и ключи идемпотентности MCP.

**Фикс.** `REVOKE TRUNCATE, TRIGGER, REFERENCES ON … FROM anon, authenticated;` (либо снять `TRUNCATE` со всех таблиц разом — он не нужен ни приложению, ни миграциям).

---

## 5. P1 — `workspaces`: три permissive-политики INSERT

**ФАКТ.** `workspaces_insert_anon` + `workspaces_insert_own` + `workspaces_insert_service_role` — все `PERMISSIVE`, `cmd=INSERT`. Адвизор такие комбинации помечает как «multiple permissive policies».

**ФАКТ (прод, транзакция с откатом).** `set local role anon; insert into public.workspaces (…, owner_id) values (…, '1111…')` — **RLS-проверку проходит**, падение происходит позже и по другой причине: триггер `init_task_counter` пишет в `workspace_task_counters`, где политика только для `service_role` ⇒ `42501`. То есть anon-вставка в `workspaces` заблокирована **побочным эффектом чужой таблицы**, а не самой политикой. Политика `workspaces_insert_anon` с условием `owner_id IS NOT NULL` сама по себе anon-вставку разрешает (и `owner_id` можно задать произвольным uuid).

**Фикс.** Убрать `workspaces_insert_anon` (или ужесточить до `owner_id = auth.uid()` и убрать дубликат `workspaces_insert_own`).

---

## 6. P2 — мутабельный `search_path` у 60 SECURITY DEFINER функций

**ФАКТ.** 60 функций с `SET search_path TO 'public'` / `'public, extensions'` / `'vault, public'` / `'public, pg_catalog'` — без `pg_temp`. Это ровно то замечание адвизора «mutable search_path». Совпадает с п.2: при `TEMP` у `PUBLIC` порядок поиска временной схемы делает эти функции подменяемыми. Часть функций (`ops_*`, `review_action`, `submit_task`, `accept_invite_link`) уже с `pg_temp` — то есть в проекте этот вопрос закрывался точечно.

**Фикс.** Единообразно `search_path = ''` + квалифицированные имена (как уже сделано в `get_workspace_core` и др.).

---

## 7. P2 — индексы

**ФАКТ.** 215 индексов в `public`, из них **39 не использованы ни разу** (`idx_scan=0`) — 2,0 МБ из 13,6 МБ. Крупнейшие: `idx_tasks_embedding` (1,2 МБ), `idx_tasks_fts` (200 КБ), `idx_workers_workspace_id`, `idx_task_column_history_moved_by`, `profiles_telegram_id_key`, `idx_tasks_dedup_key`. Крупные из них — под векторный и FTS-поиск; удалять без проверки планов нельзя.

**ФАКТ.** 3 внешних ключа без индекса: `calendar_event_invitations.copy_event_id`, `calendar_event_invitations.inviter_profile_id`, `calendar_events.connection_id`.

---

## 8. Пустые таблицы (13 из 43) — классификация

**A. Очереди с TTL/GC — пусты закономерно (7):**
`bot_task_drafts`, `bot_attach_pending`, `bot_review_fix_pending`, `telegram_message_queue`, `mcp_idempotency_keys`, `consolidation_errors`, `agent_events`.

**B. Фичи, которые есть в коде, но не включались (5):**
`workspace_documents`, `workspace_doc_chunks` (загрузка документов — роуты `/api/workspaces/[id]/documents`, UI `DocumentsCard`), `workspace_links` (внешние ссылки — CRUD в `/api/workspaces`), `workspace_telegram_chats` (привязка чатов — `/api/workspaces/[id]/settings`), `agent_memory` (**5,4 МБ на пустой таблице** — `match_agent_memory`).

**C. Служебные журналы (2):**
- `agent_events` — журнал мутаций агента. Cron `gc-agent-events` удаляет старше 7 дней; последние **мутации** были 11.12, read-only вызовы — 13.12 ⇒ журнал вычищен, пустота ожидаема. **ДОП.** ⚠️ от этой таблицы считаются `check_and_decrement_quota` (суточная квота) и минутный лимит `create_task` (`lib/shared/mcpAuth.ts:394`) — суточное окно не затрагивается 7-дневным GC, но при любом переносе учёта на `agent_tool_usage` это надо учесть.
- `dispatch_outbox` — очередь диспетчеризации; реестр доставок `dispatch_receipts` (17 строк, последняя 05.12) ⇒ очередь разбирается и чистится.

---

## 9. «Пустые» столбцы (значение NULL во всех строках) — 25

**ФАКТ (все 274 строки `tasks`):** `deadline_urgency`, `handoff_to`, `handoff_notes`, `dedup_key`, `active_claim_id` — NULL **во всех** строках, при этом **читаются кодом**:

| Колонка | Где читается | Следствие |
|---|---|---|
| `tasks.deadline_urgency` | `src/app/api/workspaces/my-data/route.ts:68`, `src/lib/api/flow.ts:68` | доска всегда получает `null` срочности |
| `tasks.active_claim_id` | `src/app/api/tasks/escalations/route.ts:78,151` | `can_retry` всегда истинно — активного claim не бывает |
| `tasks.dedup_key` | `src/lib/bot/taskHandler.ts:315` | дедупликация бот-задач никогда не срабатывала |
| `tasks.handoff_to`, `handoff_notes` | `src/app/api/tasks/[id]/escalations/handoff/route.ts` | эскалация «в человека» не пишет результат |

**ФАКТ (прочие):** `task_comments.parent_id/ref_task_id/edited_at/deleted_at` — NULL во всех 140 (нет привязки комментария, правок и удалений); `task_column_history.moved_by/metadata` — NULL во всех 365 (кто передвинул — не пишется); `profiles.avatar_url` — NULL у всех 9; `workspace_settings.board_ops_per_day` — NULL у всех 5 ⇒ квота board-ops всегда дефолт 500, `ai_mutations_per_day` задан только у «Онитаск» (300); `task_enrichments.anomaly/requested_at` — NULL у всех 81; `task_executions.heartbeat_at` — NULL у всех 17; `assignment_history.assigned_by` — NULL у всех 88; `agent_runs.next_poll_at` — NULL у всех 17; `enrichment_queue.locked_at` — NULL у всех 5; `dispatch_receipts.outbox_id` — NULL у всех 17; `mcp_agent_keys.revoked_at` — NULL у обоих; `agent_connectors.provider_version` — NULL у всех 10; `sprints.capacity` — NULL (в таблице 1 строка).

**ВЫВОД.** Это не «мусор в схеме», а признаки недописанных/неактивированных фич: поля задуманы и читаются, но заполняющего кода нет. Удалять их нельзя — сломаются читатели.

---

## 10. Побочно найдено: контур агента-исполнителя не работает с 05.12

**ФАКТ (БД, свежесть данных).**

| Таблица | Последняя запись |
|---|---|
| `agent_tool_usage` (MCP/REST-вызовы) | 13.12 17:51 |
| `agent_runs`, `agent_executions`, `dispatch_receipts`, `task_events` | **05.12** |
| `bot_task_messages`, `enrichment_queue`, `ops_pg_net_health` | 19.12 (живут) |

**ВЫВОД.** MCP/REST-контур агента работал до 13.12, а контур **исполнителя** (`ops_*`, `agent_runs`, диспетчеризация) — только до 05.12: две неницы без единого запуска. Требует отдельной проверки (ДОП.).

---

## 11. Порядок работ (предложение)

1. **P0-безопасность** одним миграционным файлом: 5 функций (REVOKE/GRANT + `search_path`), 8 вьюх (`security_invoker`), 4 таблицы (REVOKE TRUNCATE/TRIGGER/REFERENCES), `workspaces_insert_anon` (убрать/ужесточить).
2. Отдельно — чистка индекса (39 неиспользуемых, но `embedding`/`fts` не трогать) и 3 FK без индекса.
3. Отдельно — решение по «пустым» таблицам B-класса: либо включить фичи, либо удалить таблицы/колонки (после выключения читателей).
4. Отдельно — починить заполнение `deadline_urgency`, `active_claim_id`, `dedup_key`, `moved_by` (поля читаются, но не пишутся).
5. Отдельно — разобраться с контуром исполнителя (не активен с 05.12).

Проверка на каждом шаге: анонимный клиент (`anon`) не должен получать ни одной строки из чужих workspace; `service_role`-пути (бот, MCP, edge-функции) — работать без изменений.
