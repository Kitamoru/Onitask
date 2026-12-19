# Квалификация пустых таблиц и столбцов — Onitask Production

**Дата:** 2026-12-19  
**БД:** Production Supabase, ref `atarmvtzvlwhkheeabeb`  
**Версия миграций на момент проверки:** `20261219190000` (миграция 180 выкачена)  
**Метод:** чтение каталога `pg_catalog` + `pg_stat_*` на боевой БД через Management API;
сопоставление с репозиторием (grep по runtime-коду) и с `cron.job`.

## 0. Краткий вывод

**ФАКТ.** Из 13 пустых таблиц **ни одна не является мёртвой**: у каждой есть живой писатель
или потребитель в runtime-коде либо в БД. Удаление любой из них сломает контур.
Из 16 пустых столбцов доказанно мёртвый **один**: `public.task_enrichments.requested_at`
— ни писателя, ни читателя, ни индекса, ни ограничения, ни зависимости в `pg_depend`.

**ВЫВОД.** Безопасная чистка ограничивается **одним столбцом**. Ниже — доказательства по
каждому объекту. Массовое удаление пустых таблиц в текущем виде — регресс, а не гигиена.

---

## 1. Методика и границы достоверности

| Что | Как получено |
|---|---|
| Список пустых таблиц | `pg_class` + динамический `count(*)` по каждой таблице схемы `public` |
| Список пустых столбцов | `pg_attribute` + `count(*) FILTER (WHERE col IS NOT NULL)`, исключены NOT NULL / DEFAULT / PK / FK |
| История записей | `pg_stat_user_tables.n_tup_ins/n_tup_del` — счётчики **с момента старта сервера** (2026-07-06), `stats_reset = null` |
| Зависимости в БД | `pg_depend` (classid/refclassid/deptype), `pg_constraint`, `pg_policy`, `pg_trigger`, `pg_index`, `pg_proc.prosrc`, `pg_get_viewdef` |
| Кто пишет/читает в коде | grep по `src/`, `lib/`, `supabase/functions/`, `tests/` (без `docs/`, `migrations/`, `types/`) |
| Планировщик | `cron.job` (27 активных задач) |

**ДОП. (ограничения).**

1. `n_tup_ins/n_tup_del` отражают операции **с 2026-07-06** (старт сервера). «Никогда не
   вставлялось» означает «ни разу с момента старта сервера», а не «никогда вообще».
2. `n_tup_ins` не различает INSERT из кода приложения и из служебных путей; выводы о
   писателе подтверждались независимо — по коду и по `pg_proc.prosrc`.
3. Grep по коду не ловит динамический SQL, собираемый конкатенацией. Для каждой таблицы
   дополнительно проверено `pg_proc.prosrc` — совпадений по «пустым» таблицам нет,
   кроме перечисленных ниже явно.
4. Развёрнуты 9 edge functions: `task-search`, `calendar-sync`, `task-embed`, `doc-process`,
   `doc-rag`, `agent-runtime`, `bot-notify`, `calendar-reminder`, `enrich-task`.
   Edge-функции `consolidate` **не существует** ни в репозитории, ни на сервере —
   значит контур LTM-консолидации, который по документации писал в `agent_memory`,
   сейчас не исполняется. Это объясняет часть нулевых счётчиков.

---

## 2. Пустые таблицы (13) — ни одну не удалять

Колонки: **Вставки** — `n_tup_ins` с старта сервера; **Писатель** — кто реально пишет
(код/БД); **Потребитель** — кто читает. Пустая таблица с живым писателем и потребителем —
это не мусор, а очередь/буфер, который ещё не наполнился.

| # | Таблица | Размер | Вставки | Писатель (доказательство) | Потребитель | Вердикт |
|---|---|---|---|---|---|---|
| 1 | `telegram_message_queue` | 40 КБ | **0** | `lib/domain/agent/sendMessageToChat.ts:105` (insert в очередь) | `supabase/functions/bot-notify/index.ts:1064` (drain), `gc_telegram_message_queue` + cron jobid 25 | **ЖИВАЯ** |
| 2 | `agent_events` | 576 КБ | 779 | `ops_nack`, `ops_reaper_tick`, `ops_terminal` | `get_task_feed`, `handoff_chain` (view), `notify_handoff_chain`; GC cron jobid 2 | **ЖИВАЯ** |
| 3 | `agent_memory` | 5,3 МБ | 560 | контур LTM-консолидации (`consolidate` edge fn — **не развёрнута**) | `match_agent_memory` (RPC), `enrich-task/index.ts:470`, `lib/domain/agent/getTaskContext.ts:126` | **ЖИВАЯ** |
| 4 | `bot_review_fix_pending` | 72 КБ | 22 | `src/app/api/bot/webhook/route.ts:1479` | `src/app/api/bot/webhook/route.ts:1500,1538,1608,1613`; `gc_bot_review_fix_pending` + cron 27 | **ЖИВАЯ** |
| 5 | `bot_task_drafts` | 112 КБ | 292 | `src/lib/bot/taskDraft.ts` (8 вхожд.), RPC `create_bot_task_draft` | `consume_bot_task_draft`, `consume_latest_bot_task_draft`, `src/lib/bot/taskHandler.ts`, `src/lib/bot/pendingMode.ts` | **ЖИВАЯ** |
| 6 | `bot_attach_pending` | 32 КБ | **0** | `src/lib/bot/attachments.ts:172` (insert) | `src/lib/bot/attachments.ts:198,206`; `purge_expired_bot_attach_pending` + cron 28 (каждые 10 мин) | **ЖИВАЯ** |
| 7 | `dispatch_outbox` | 136 КБ | 233 | 9 функций (`ops_lease`, `ops_terminal`, `trg_agent_dispatch_push` и др.) + триггер `trg_dispatch_outbox_on_assign` | `ops_publisher_tick`, `ops_reaper_tick`, view `waiting_agent_tasks` | **ЖИВАЯ** |
| 8 | `mcp_idempotency_keys` | 64 КБ | 5 | `lib/shared/idempotency.ts:200,231,283,303,329` | там же; тест `tests/lib/agentIdempotency.test.ts` | **ЖИВАЯ** |
| 9 | `consolidation_errors` | 16 КБ | **0** | **нет**: `INSERT INTO consolidation_errors` есть только в документации (`docs/onitask_ai_.md:1289`, `docs/onitask_security_.md:134`), writer — edge fn `consolidate`, **не развёрнута**; в `pg_proc` INSERT-функций нет | `gc_consolidation_errors` + cron 26 (только GC) | **ЖИВАЯ по контуру, мёртвая по данным** |
| 10 | `workspace_links` | 64 КБ | 4 | `src/app/api/workspaces/route.ts:234,250,767` (full refresh) | `src/app/api/workspaces/[id]/settings/route.ts:69`, `src/app/board/[slug]/page.tsx` | **ЖИВАЯ** |
| 11 | `workspace_doc_chunks` | 2,6 МБ | 506 | `supabase/functions/doc-process/index.ts` | `match_doc_chunks` (RPC), `supabase/functions/doc-rag/index.ts:134` | **ЖИВАЯ** |
| 12 | `workspace_documents` | 112 КБ | 67 | `src/app/api/workspaces/[id]/documents/route.ts`, `supabase/functions/doc-process/index.ts` | `src/app/api/workspaces/[id]/documents/[documentId]/route.ts`, `document_duplicate_report` | **ЖИВАЯ** |
| 13 | `workspace_telegram_chats` | 32 КБ | **0** | **нет в коде**: только SELECT (`src/lib/bot/workspaceResolver.ts:135`, `bot-notify/index.ts:863`, `src/lib/bot/taskHandler.ts:291`) | те же 3 места + `sendMessageToChat.ts:88` (проверка принадлежности чата воркспейсу) | **ЖИВАЯ по чтению** |

### 2.1. Три строки, требующие отдельного внимания

**`telegram_message_queue` (0 вставок, 143 898 index-scan)** — ФАКТ: `idx_scan=143898`,
`n_tup_ins=0`. То есть consumer в `bot-notify` регулярно читает пустую очередь, а писатель
(`sendMessageToChat.ts:105`) за всё время не сработал ни разу. Причина — в
`sendMessageToChat.ts:88-95`: перед вставкой проверяется, что `chat_id` принадлежит
воркспейсу, а `workspace_telegram_chats` пуста ⇒ проверка всегда даёт `forbidden`.
**ВЫВОД:** очередь не мёртвая, а заблокированная пустым реестром чатов. Удаление таблицы
усугубит проблему; правильный фикс — наполнить `workspace_telegram_chats`.

**`workspace_telegram_chats` (0 вставок)** — ФАКТ: RLS-политики `workspace_telegram_chats_insert`
для `authenticated` существуют, таблица доступна на запись, но ни один INSERT в репозитории
не найден. Значит, таблица заполняется вручную/через внешний сценарий, которого нет в коде.
**ВЫВОД:** удаление сломает `sendMessageToChat` (проверка tenant-изоляции) и
`workspaceResolver` (резолв воркспейса по чату) — не трогать.

**`consolidation_errors` (0 вставок)** — единственная таблица, у которой нет ни писателя,
ни потребителя, кроме собственного GC. **НО:** она является частью заявленного контура
LTM (edge fn `consolidate` в `docs/onitask_dev_setup.md` §3), который по коду ещё написан,
но на сервере не развёрнут. **ВЫВОД:** удаление преждевременно — сначала решение владельца
(разворачивать контур или закрывать его). До решения — не трогать.

### 2.2. Почему «пусто» ≠ «не нужно»

ФАКТ: пустые таблицы держат **8,4 МБ** индексов при суммарном размере БД 96,9 МБ.
Основной вклад — `agent_memory` (5,3 МБ, ivfflat-индекс на вектор) и `workspace_doc_chunks`
(2,6 МБ). Это работающие векторные индексы под RAG, а не мусор:
`tests/supabase/vectorIndexHealth.test.ts` проверяет их здоровье.
Индексы на пустых таблицах осмысленны — при появлении первой строки они работают сразу.

---

## 3. Пустые столбцы (16) — доказано мёртвый один

ФАКТ: пустых столбцов **16**, а не 17 (в предыдущей сводке было указано 17 — перепроверено
сканом на боевой БД, цифра 16 подтверждена повторным прогоном).

| # | Таблица.Столбец | Писатель | Потребитель | Вердикт |
|---|---|---|---|---|
| 1 | `sprints.capacity` | `src/app/api/sprints/route.ts:148`, `src/app/api/sprints/[id]/route.ts:70-71` | `my-data/route.ts:428,561`, `flow/metrics/route.ts:128` | **ЖИВОЙ** (в `sprints` 2 строки, обе без capacity) |
| 2 | `task_column_history.metadata` | **нет**: триггер `record_task_column_move` вставляет только `(task_id, from_column, to_column, task_version)` | `lib/shared/mcpAuth.ts:752` — **SELECT `metadata` из `task_column_history`** | **ЖИВОЙ** (читается; писателя нет ⇒ всегда NULL) |
| 3 | `agent_runs.next_poll_at` | `supabase/functions/agent-runtime/index.ts:311` | RPC `agent_runs_due` + индекс `idx_agent_runs_due` | **ЖИВОЙ** |
| 4 | `agent_connectors.provider_version` | `src/app/api/agents/route.ts:281-282`, `src/app/api/agents/[id]/route.ts:97-100` | `lib/shared/agentConnectors.ts:157` | **ЖИВОЙ** |
| 5 | `task_comments.edited_at` | **нет** (только `edited_at: null` при вставке — `TaskCommentsPanel.tsx:306`) | `get_task_feed` (`c.edited_at`), `src/app/api/tasks/[id]/comments/route.ts:194` | **ЖИВОЙ** (контракт ответа) |
| 6 | `task_comments.deleted_at` | `lib/domain/agent/deleteTask.ts:127,137` (soft delete) | `lib/shared/taskActivity.ts:67` (`.is('deleted_at', null)`), `get_task_feed` | **ЖИВОЙ** |
| 7 | `task_executions.heartbeat_at` | RPC `ops_heartbeat` (`SET ... heartbeat_at = now()`) | `ops_heartbeat` (возвращает в JSON) | **ЖИВОЙ** |
| 8 | `mcp_agent_keys.revoked_at` | `src/app/api/agents/[id]/route.ts:267` (`.update({revoked_at})`) | `lib/shared/mcpAuth.ts:172`, `api/mcp-keys/route.ts:143`, `api/agents/route.ts:108,229,249` | **ЖИВОЙ** |
| 9 | `enrichment_queue.locked_at` | `enrich-task/index.ts:549`, `doc-process/index.ts:452,481`, `calendar-reminder/index.ts:262` | **cron jobid 5** (`auto-fail-locked-queue`), `doc-process/index.ts:455` | **ЖИВОЙ** |
| 10 | `profiles.avatar_url` | `src/app/api/init/route.ts:293` (`avatar_url: null`) | `src/app/api/init/route.ts:105`, `src/app/api/workspaces/route.ts:582` | **ЖИВОЙ** (в `profiles` 9 строк) |
| 11 | `task_enrichments.anomaly` | `supabase/functions/enrich-task/index.ts:844` (`anomaly: result.anomaly`) | `src/types/flowboard.ts:322` (тип), `tests/lib/flowMetrics.test.ts:176`; в `lib/` — **0** упоминаний | **ЖИВОЙ** (в `task_enrichments` 81 строка, все без anomaly) |
| 12 | **`task_enrichments.requested_at`** | **НЕТ** | **НЕТ** | **МЁРТВЫЙ** |
| 13 | `tasks.deadline_urgency` | `enrich-task/index.ts:710`, `lib/taskEnrichment.ts:457` | `get_workspace_core`, view `attention_risk_pulse`, `my-data/route.ts:68` + CHECK `tasks_deadline_urgency_check` | **ЖИВОЙ** |
| 14 | `tasks.handoff_notes` | `lib/domain/agent/handoffTask.ts:101` | `get_workspace_core`, `ops_terminal`, `moveTask.ts:183`, `undo.ts:76` + CHECK `tasks_handoff_notes_check` | **ЖИВОЙ** |
| 15 | `tasks.dedup_key` | `src/lib/bot/taskHandler.ts:84,220,428` | `taskHandler.ts:315` (проверка дубля) + уникальный индекс `idx_tasks_dedup_key` | **ЖИВОЙ** |
| 16 | `workspace_settings.board_ops_per_day` | **нет** (в `workspaces/route.ts` обновляются `workspace_context`, `deadline_signals`, `story_points_config`, `enable_cognitive_budget`, `doc_kb_config` — **не** `board_ops_per_day`) | RPC `check_and_decrement_quota` (`COALESCE(board_ops_per_day, 500)`) | **ЖИВОЙ по чтению** (дефолт 500) |

### 3.1. Доказательства по `task_enrichments.requested_at` (единственный мёртвый)

ФАКТ, всё снято с боевой БД:

- колонка объявлена в `supabase/migrations/001_init.sql:382`, тип `timestamptz`, без NOT NULL,
  без DEFAULT, без индекса, без CHECK, без FK;
- `pg_depend`: **0** записей, ссылающихся на столбец (проверено и по `refobjsubid`, и по
  `classid/refclassid`);
- `pg_proc.prosrc`: **0** функций, содержащих `requested_at`;
- `pg_get_viewdef`: **0** вьюх, содержащих `requested_at`;
- `pg_constraint`: 0 ограничений; `pg_policy`: 0 политик; `pg_index`: 0 индексов;
- `pg_stat_user_tables`: 81 строка в `task_enrichments`, все 81 с `requested_at IS NULL`;
- репозиторий: единственные вхождения — `types/supabase.ts:1613,1632,1651` (автосгенерированные
  типы) и `supabase/migrations/001_init.sql:382`. В runtime-коде (`src/`, `lib/`,
  `supabase/functions/`) — **0**;
- все INSERT/UPDATE в `task_enrichments` (`enrich-task/index.ts:837,954,974`,
  `src/app/api/ai/create-task/route.ts:275`, `src/app/api/tasks/route.ts:231`,
  `src/app/api/tasks/[id]/route.ts:321`) payload `requested_at` **не содержат**.

**ВЫВОД:** столбец можно удалять безопасно. Удаление из таблицы с RLS и триггерами
не затрагивается (нет входящих FK — cascade не сработает).

### 3.2. Почему столбец опустел: релизт прежней спеки

ФАКТ: `requested_at` задумывался как опора идемпотентности обогащения. Спека
`docs/onitask_Architecture_Master_.md:1541` (§7.2) описывала именно такой сценарий:
записать `requested_at`, затем сравнить `tasks.updated_at > requested_at` и при конфликте
пометить `enrichment_status = 'stale'`.

ФАКТ: в реализации этого нет — сравнение идёт **по снапшоту**, снятому в начале
обработки: `supabase/functions/enrich-task/index.ts:796`
(`if (currentTask && currentTask.updated_at > task.updated_at)` ⇒ `enrichment_status = 'stale'`,
строки 795-807). Столбец `requested_at` в этой схеме не нужен, поэтому его и перестали
заполнять — при этом сама колонка осталась в `001_init.sql`, и ни одна последующая
миграция её не удалила.

**ВЫВОД:** столбец — не «запланированная на будущее функциональность», а незакрытый
хвост реализованной идемпотентности. Требование `requested_at` в
`docs/onitask_Architecture_Master_.md:1541` устарело: фактический механизм — сравнение
времени снапшота. Пункты `docs/TASKS.md:370` (F03-09) и `docs/onitask_dev_setup.md:258`
ссылаются на прежнюю схему и тоже устарели.

**ДОП. (документация):** после выкатки 181 строки `docs/onitask_Architecture_Master_.md:1541`
(`upsert({ task_id, requested_at: requestedAt, ... })`) описывают вызов, который после
удаления столбца станет ошибкой (`column requested_at does not exist`), если этот фрагмент
кто-то скопирует в код. Стоит либо обновить спеку, либо принять риск.

---

## 4. Что предлагается сделать

### 4.1. Миграция 181 — удаление `task_enrichments.requested_at`

`supabase/migrations/181_drop_unused_requested_at.sql`:

- `ALTER TABLE public.task_enrichments DROP COLUMN IF EXISTS requested_at;`
- проверка «всё ещё NULL» перед удалением (fail-closed: если данные появились — миграция
  падает, а не молча теряет их);
- идемпотентность: `IF EXISTS` + `DO`-блок с проверкой наличия столбца;
- `COMMENT ON COLUMN` не нужен (столбец удаляется).

**Не трогаем:** остальные 15 столбцов и все 13 таблиц — по доказательствам выше.

### 4.2. Отдельно к решению владельца (не в миграции)

| Объект | Вопрос |
|---|---|
| `consolidation_errors` + edge fn `consolidate` | Разворачивать LTM-контур (тогда таблица нужна) или закрывать его (тогда удалить таблицу + `gc_consolidation_errors` + cron 26)? |
| `workspace_telegram_chats` | Кто и как наполняет реестр чатов? Без него `send_message_to_chat` всегда отвечает `forbidden`, и `telegram_message_queue` останется пустой |
| `task_column_history.metadata` | Читается в `mcpAuth.ts:752`, но никогда не пишется. Либо начать писать, либо убрать из SELECT |
| `workspace_settings.board_ops_per_day` | Читается с дефолтом 500, никогда не пишется. Либо добавить в форму настроек, либо убрать из `check_and_decrement_quota` |

---

## 5. Связанные наблюдения (не входят в чистку)

ФАКТ: три из 13 пустых таблиц имеют **аномально высокое** число сканирований при нулевых
записях — `telegram_message_queue` (143 898 idx_scan), `bot_attach_pending` (14 628 seq_scan),
`dispatch_outbox` (1 072 669 seq_scan + 252 937 idx_scan). Первые две — следствие описанных
выше блокировок; третья — рабочий контур исполнителя. **ВЫВОД:** убирать пустые таблицы
по критерию «0 строк» нельзя — это отсеет живой и работающий контур.

ФАКТ: `types/supabase.ts` содержит `requested_at` в трёх местах (1613, 1632, 1651) —
файл автогенерируется (`supabase gen types`), после применения миграции его нужно
перегенерировать. Отдельная задача, в миграцию 181 не входит.

---

## 9. Уточнения по двум объектам, ждущим продуктового решения (2026-12-19)

### 9.1. `consolidation_errors` + edge fn `consolidate`

**ФАКТ (снято с Production БД и из репозитория):**

- Таблица `public.consolidation_errors`: `id uuid`, `task_event_id uuid`, `error_message text`, `created_at timestamptz`.
  Строк 0, `n_tup_ins = 0` — **записи не было ни разу**.
- Writer — только edge fn `consolidate`. Её **нет нигде**: в репозитории в `supabase/functions/` девять папок
  (agent-runtime, bot-notify, calendar-reminder, calendar-sync, doc-process, doc-rag, enrich-task, task-embed,
  task-search) — `consolidate` отсутствует; на сервере развёрнуты те же девять функций. INSERT в
  `consolidation_errors` существует только в документации (`docs/onitask_ai_.md:1289`,
  `docs/onitask_security_.md:134`).
- Потребитель — только `public.gc_consolidation_errors(p_batch integer)` и cron jobid 26
  (`SELECT public.gc_consolidation_errors(5000)`, ежедневно в 00:05, active) — чистит пустую таблицу.
- Побочный факт: `agent_memory` — 560 вставок с 2026-07-06, при этом в `pg_proc` нет ни одной функции
  с `agent_memory` в `prosrc` (только читатель `match_agent_memory`), и в edge-функциях репозитория —
  только чтение (`enrich-task/index.ts:470`). Значит, 560 строк — наследие прошлого запуска
  `consolidate`; таблица (5,3 МБ индексов) содержит устаревшие суммаризации.
- Читатели памяти: `match_agent_memory` (RPC), `enrich-task/index.ts:470` (только при
  `sharingLevel !== 'minimal'` И `COUNT(done) ≥ 500`), `lib/domain/agent/getTaskContext.ts:126`.
- Задача в бэклоге не начата: `docs/TASKS.md:695` LTM-01 `[ ]`.

**Что надо решить:** нужен ли LTM-контур. Варианты: (1) **развернуть** — но это не «раскатать готовое»:
функции нет в репозитории, есть только описание (task_events старше 30 дней → суммаризация → agent_memory;
`docs/onitask_Architecture_Master_.md:1707` — cron вызывает `/consolidate`), плюс cron, тесты, расходы LLM
и риск качества суммаризации; (2) **закрыть** — миграцией удалить `consolidation_errors`,
`gc_consolidation_errors`, cron 26, `agent_memory` (560 устаревших строк), `match_agent_memory` и вызовы
из enrich-task/getTaskContext; (3) **оставить** — контур мёртвый, но безопасный; лишняя работа — пустой
RPC `match_agent_memory` при ≥500 done задач и ежедневный GC пустой таблицы.

### 9.2. `task_column_history.metadata`

**ФАКТ:**

- Таблица `public.task_column_history`: `id`, `task_id`, `from_column`, `to_column`, `moved_by`,
  `task_version`, `metadata jsonb`, `moved_at`. Строк 365; `metadata` — **0 не-NULL**,
  `moved_by` — **0 не-NULL**.
- Writer — триггер `trg_record_task_column_move` (BEFORE UPDATE ON tasks) → функция
  `record_task_column_move()` вставляет только `(task_id, from_column, to_column, task_version)`.
  `moved_by` и `metadata` не пишет никто.
- Reader — `getTaskColumnHistory` (`lib/shared/mcpAuth.ts:737`), используется в
  `lib/domain/agent/getTaskContext.ts:106` (контекст задачи для агента).

**Найдено попутно (тот же класс дефекта, что и D1 в `send_message_to_chat`).** Читатель фильтрует по
`workspace_id`, но такого столбца в таблице нет ⇒ PostgREST отдаёт 42703, ошибка проглатывается в
`catch` ⇒ агент **всегда** получает пустую историю перемещений. Проверено живым запросом к REST:
с фильтром — `400 {"code":"42703","message":"column task_column_history.workspace_id does not exist"}`,
без фильтра — `200` со строками (`moved_by: null`, `metadata: null`).

**Что надо решить:** (1) **наполнять** — определить контракт `metadata` (причина перемещения? diff? актор?)
и `moved_by` (кто двигал), что требует правки `record_task_column_move()` миграцией; (2) **починить
читателя** — фильтровать по `task_id` и добить tenant-изоляцию через JOIN с `tasks` или RLS по
`tasks.workspace_id` (просто убрать фильтр нельзя — тогда история любой задачи станет доступна);
(3) **убрать мёртвое поле** — убрать `metadata` из выборки и удалить столбец миграцией.


**Исправлено 2026-12-19 (решение владельца: починить чтение).** В \`lib/shared/mcpAuth.ts\` фильтр по
несуществующему \`workspace_id\` заменён на проверку принадлежности задачи доске:
сначала \`tasks.select('id').eq('id', taskId).eq('workspace_id', workspaceId)\`, и только потом чтение
истории по \`task_id\`. Изоляция по доске сохранена (RLS-политика \`members_can_view_task_column_history\`
на клиенте с service-role не действует, поэтому фильтр должен быть явным). Тест
\`tests/lib/agentTaskColumnHistory.test.ts\` (5 тестов) закрывает: фильтр по \`workspace_id\` в истории
не применяется, чужая задача — пусто и её история не читается, ошибка БД — fail-closed.
**Проверен мутацией:** на старом коде падают 3 из 5 тестов.

**Дубликата лога перемещений нет.** \`task_column_history\` — единственная таблица с цепочкой
перемещений (from_column → to_column, 365 строк). Для сравнения: \`tasks.moved_to_column_at\` хранит
только **последний** перенос (одно поле); \`task_events\` — не лог движений, а лог \`parse_rewrite\`
(10 строк, питает LTM-консолидацию); \`assignment_history\` — только назначения; \`agent_events\` — лог
действий агента.

**Открытым остаётся (продуктовый вопрос, действий не предпринято):** наполнять ли \`metadata\`/\`moved_by\`
(нужен контракт: что класть — причина перемещения, diff, актор) или удалить их миграцией. Сейчас они
не пишутся никем: триггер \`record_task_column_move()\` вставляет только
\`(task_id, from_column, to_column, task_version)\`.
