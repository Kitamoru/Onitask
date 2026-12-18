# Аудит архитектурной ёмкости Onitask

**Роль:** архитектор нагрузки (load-architect)  
**Дата:** 2026-12-16  
**Объём:** Next.js 15 App Router (78 route handlers) + Supabase (164 миграции, 9 Edge Functions, pg_cron, Realtime, pg_net)  
**Метод:** статический анализ кода и SQL в рабочем дереве `feat-auto-20261216-bbcbd6fe`. Нагрузочного прогона не было — все количественные оценки помечены как **ВЫВОД** и выведены из статики.

## Легенда маркировки

| Метка | Значение |
|---|---|
| **ФАКТ** | Проверяемое утверждение о коде/SQL, подтверждённое ссылкой `файл:строка` |
| **ВЫВОД** | Оценка/экстраполяция автора на основе фактов |
| **ДОП.** | Требует проверки в живом окружении (dashboard, тариф, нагрузочный прогон) |

---

# 1. Топология и ключевые решения

## 1.1. Слои

| Слой | Реализация | ФАКТ |
|---|---|---|
| Клиент | Telegram Web App, React Query + Supabase JS (anon key) | `src/lib/supabase/client.ts:16` |
| API | Next.js 15 Route Handlers на Vercel, регион `dub1` | `vercel.json:5` |
| Серверный доступ к БД | **service_role** (BYPASSRLS) через PostgREST, клиент — module-singleton | `lib/supabase.ts:21-55` |
| БД | Supabase Postgres + RLS + триггеры + pg_cron + pg_net + Realtime | 164 миграции |
| Edge | 9 функций Deno, все с `verify_jwt = false` | `supabase/config.toml`, `supabase/functions/*` |
| Агентский контур | Ops API (REST) + outbox/reaper/publisher + Realtime wake | `060`, `062`, `067`, `071` |

## 1.2. Ключевое архитектурное решение, определяющее всю модель нагрузки

**ФАКТ.** Все серверные чтения и записи идут через `createServerClient()`, который использует `SUPABASE_SERVICE_ROLE_KEY` и **обходит RLS** (`lib/supabase.ts:41-53`). Решение зафиксировано как намеренное в `002_rls.sql:8-14` (`"Route Handlers → service_role → bypass RLS (основной путь для всех мутаций)"`).

**ФАКТ.** При этом клиент TWA **не имеет Supabase JWT** — аутентификация идёт по Telegram initData (`lib/api-auth.ts:36-58`). Это прямо зафиксировано в `076_task_comments.sql:22`: `"Realtime: клиент TWA не имеет Supabase-JWT → postgres_changes не доставит"`.

**ВЫВОД (архитектурное следствие #1).** RLS **не находится на горячем пути нагрузки**. Индексоразрушающие политики (см. §4.1) — это риск для Data API и для будущего перехода на anon+RLS, но **не** источник текущей деградации под нагрузкой. Основной риск производительности лежит в service_role-пути: неограниченные выборки, view-сканы и broadcast-амплификация.

**ВЫВОД (архитектурное следствие #2).** Приложение **не использует `pg`** — grep по `src` не нашёл ни одного импорта `pg`/`Pool` (`pg` есть только в `package.json` как зависимость). Весь трафик Next.js → БД идёт по HTTP через PostgREST. Следовательно:
- число TCP-соединений к Postgres **не растёт** от числа лямбд Vercel — его определяет пул PostgREST/пулера Supabase;
- но каждый запрос Route Handler = **+1 HTTP-хоп**, и, главное, **каждый параллельный `Promise.all` занимает отдельное соединение пула**.

**ФАКТ.** `lib/taskEnrichment.ts:46-50, 104-108` — module-level `Map` без TTL и без ограничения размера (кеш workspace info и worker names) на инстансе лямбды.

---

# 2. Модель ёмкости

## 2.1. Допущения (ВЫВОД — необходимы для пересчёта под конкретный тариф)

| # | Допущение | Значение | Обоснование |
|---|---|---|---|
| A1 | Одновременный пользователь = одна активная TWA-сессия с открытой доской | — | продукт — доска задач |
| A2 | Удельный темп запросов на пользователя | **3.5 req/min** | board-counts poll 60 с (`src/hooks/useBoardCounts.ts:34`) + 1 metrics-инвалидация + 0.5 refetch списка + 0.5 write |
| A3 | Задач на workspace | 500 / 1 000 / 5 000 | линейный рост с числом пользователей (≈10 юзеров на доску) |
| A4 | Размер строки `tasks` | **≈6 КБ** | `embedding vector(1024)` ≈ 4 КБ + jsonb `metadata` + title/description (`001_init.sql:184-235`) |
| A5 | План Vercel | **неизвестен** | `vercel.json` не содержит `functions`/`maxDuration`; см. §3 |

**ВЫВОД.** A4 критичен: `GET /api/tasks` делает `select('*')` (`src/app/api/tasks/route.ts:72`), то есть **выгружает 1024-мерный вектор на каждую задачу**. На 500 задачах это ≈3 МБ ответа, на 5 000 — ≈30 МБ.

## 2.2. DB round-trips на один запрос API (ФАКТ, подсчёт по коду)

| Route | Запросов к БД | Из них тяжёлых | Комментарий |
|---|---|---|---|
| `GET /api/tasks` | **8** | 1 COUNT (`count:exact`) + выборка `select('*')` | auth(1) + membership(1) + tasks+count(2) + enrichTaskRowsBatch(4) |
| `POST /api/flow/metrics` | **15-16** | **5 view-скана по tasks** | auth(1) + workers(1) + `Promise.all` из 10 запросов + profiles(1) + task_column_history(1) |
| `POST /api/workspaces/board-counts` | **10** | **4 view-скана по tasks** | auth(1) + workers(1) + `Promise.all` из 8 запросов |
| Мутация задачи (PATCH/move) | **12-20** | триггерные записи | см. §2.4 |

**ФАКТ.** `Promise.all` из 10 запросов в `src/app/api/flow/metrics/route.ts:70-95` и из 8 в `src/app/api/workspaces/board-counts/route.ts:69-101`. Каждый элемент `Promise.all` — отдельное HTTP-соединение к PostgREST (пул внутри одного запроса не переиспользуется).

**ФАКТ.** `src/app/api/flow/metrics/route.ts:112-121` — `.in('task_id', taskIds)` по **всем** задачам workspace без лимита. `taskIds` = результат `supabase.from('tasks').select(...).eq('workspace_id', ...)` без `limit`.

## 2.3. Суммарная нагрузка по масштабам (ВЫВОД на базе A1-A4)

Обозначения: `Q` — DB-запросов в секунду, `V` — запросов к view-ам по tasks в секунду, `C` — требуемых одновременных соединений с пулом PostgREST.

| Масштаб | Польз. | Задач/доска | `GET /api/tasks` payload | Q (запросов/с) | V (view/с) | C (соединений, нужно) | Узкое место |
|---|---|---|---|---|---|---|---|
| **500** | 500 | 500 | **3 МБ** | ≈233 | ≈42 | ≈6-9 | Пул PostgREST (10) + view-сканы; payload 3 МБ на мобильном |
| **1 000** | 1 000 | 1 000 | **6 МБ** | ≈466 | ≈83 | ≈13-20 | **Пул PostgREST** — запросы встают в очередь; + IN-list 37 КБ |
| **5 000** | 5 000 | 5 000 | **30 МБ** | ≈2 330 | ≈417 | ≈50-100 | **Всё сразу**: 414 на IN-list, 30 МБ payload, O(N) broadcast |

Расчёт: `Q = users × 3.5 req/min × avg_q / 60`; `avg_q ≈ 8.5` (взвешенно по §2.2); `V ≈ 0.19 × Q` (доля view-запросов); `C = Q × avg_latency` при `avg_latency ≈ 30 мс` (view — 100-200 мс, индексные — 2-5 мс).

**ВЫВОД.** При 1 000 пользователях **требуемое** число одновременных соединений (13-20) превышает типовой пул PostgREST (`pool_size` по умолчанию 10). Очередь формируется в пуле, а не в Postgres: запросы не падают, растёт latency — head-of-line blocking на уровне пула.

**ФАКТ (ограничение).** В `src` нет ни одного `export const maxDuration`, кроме `bot/webhook` (60) и `ai/transcribe` (30) — grep `maxDuration` по `src` даёт ровно эти два совпадения. Тяжёлые роуты (`flow/metrics`, `board-counts`, `tasks`) работают на **дефолтном лимите длительности** (10 с на Hobby / 15 с на Pro для Node-функций). Это жёсткий потолок: при view-сканах по 5 000 задач запрос не уложится и будет обрезан по таймауту.

## 2.4. Write amplification на одну мутацию задачи (ФАКТ по триггерам)

**ФАКТ.** На `public.tasks` установлено 13 триггеров (`001_init.sql:1539-1600`, `046`, `064`, `065`, `097`, `135`, `142`, `143`). Одна операция «переместить задачу» порождает:

| Триггер | Тип | Что пишет | ФАКТ-ссылка |
|---|---|---|---|
| `trg_record_task_column_move` | BEFORE UPDATE | INSERT `task_column_history` | `001_init.sql:1553` |
| `trg_invalidate_task_embedding` | BEFORE UPDATE | UPDATE `tasks` (embedding=NULL) → **+1 запись в tasks** | `001_init.sql:1544` |
| `trg_bump_task_version` | AFTER UPDATE | UPDATE `tasks` (version++) → **+1 запись в tasks** | `046_bump_task_version_trigger.sql:23` |
| `trg_tasks_human_override_claim` | AFTER INSERT | UPDATE `tasks` | `065_human_override_trigger.sql:49` |
| `trg_cascade_unblock` | AFTER UPDATE column | UPDATE N downstream-задач | `001_init.sql:1565` |
| `trg_escalation_alert` / `trg_resolution_notify` | AFTER UPDATE needs_human | INSERT `enrichment_queue` | `001_init.sql:1570,1574` |
| `trg_update_assignment_outcome` | AFTER UPDATE | INSERT `assignment_history` | `001_init.sql:1579` |
| `trg_context_invalidate_tasks` | AFTER UPDATE | UPDATE `workspace_settings` | `001_init.sql:1584` |
| `trg_dispatch_outbox_on_assign` | AFTER UPDATE | INSERT `dispatch_outbox` | `064_dispatch_producer_and_review_reason.sql:215` |
| `trg_enqueue_duplicate_check` | AFTER INSERT | INSERT `enrichment_queue` | `001_init.sql:1560` |

**Итого на одну мутацию: 3-4 записи в `tasks` + 3-6 записей в служебные таблицы.** Одна строка `tasks` изменяется 3 раза за одну бизнес-операцию.

**ФАКТ (подтверждённая проблема).** `src/app/api/ai/create-task/route.ts:270-273`: `"обогащение … поднимает tasks.version между lease и ops_terminal и роняет CAS — результат агента теряется"`. Это прямое следствие `trg_invalidate_task_embedding` + `trg_bump_task_version`.

## 2.5. Realtime и broadcast-амплификация

| Слой | ФАКТ |
|---|---|
| Клиентские подписки | `flowboard-tasks-{ws}` (postgres_changes, `src/lib/realtime/tasks.ts:105`), `flowboard-metrics-{ws}` (broadcast, там же:201), `global-tasks-{ws}` (postgres_changes, `src/contexts/DataContext.tsx:664`), `task-comments-{taskId}` (broadcast, `src/app/api/tasks/[id]/comments/route.ts:206`) |
| Серверные broadcast | Канал **`flowboard-metrics` — без workspace в имени**, payload несёт `workspace_id`, клиент фильтрует локально (`src/lib/realtime/tasks.ts:205-209`) |
| Кто рассылает | `src/app/api/tasks/[id]/route.ts:347,484`; `.../relations/route.ts:206`; `.../escalations/*/route.ts`; `.../workers/*/route.ts` |

**ВЫВОД (амплификация).** Одна мутация задачи → broadcast на **общий** канал `flowboard-metrics` → все подключённые клиенты получают событие → каждый клиент делает `POST /api/workspaces/board-counts` → **10 DB-запросов каждый, 4 из которых — view-сканы по tasks**.
При 5 000 клиентах: 1 мутация → 5 000 × 10 = **50 000 DB-запросов**. При 1 000 клиентах и 10 мутациях/мин → 100 000 запросов/мин ≈ **1 667 запросов/с** — в 7 раз больше, чем весь остальной трафик вместе взятый.

**ФАКТ.** `src/app/api/workspaces/[id]/invite/route.ts:12` — `TODO: Add rate limiting (10/IP/15min) — post-MVP`. Иных механизмов rate-limit в `src` нет (grep по `rate.limit|429` даёт только обработку `429` в `src/app/api/mcp/route.ts:588-1105`).

**ВЫВОД.** На горячем read-пути (`/api/tasks`, `/api/workspaces/board-counts`, `/api/flow/metrics`) **нет ни backpressure, ни rate limit, ни кэш-слоя**. Система уязвима к «стампику» от одного неисправного клиента (retry-цикл): множитель нагрузки не ограничен.

## 2.6. Write-пути вне мутаций: single-writer и очереди

**ФАКТ. Single-writer на нумерацию задач.** `public.next_task_number()` (`001_init.sql:613-630`) делает `UPDATE public.workspace_task_counters SET last_number = last_number + 1 WHERE workspace_id = ... RETURNING` — **эксклюзивная блокировка одной строки на весь workspace**.

**ВЫВОД.** Все создания задач одного workspace сериализуются на одной строке. При 5 000 пользователей (≈500 досок) внутри доски конкуренция невелика, но при корпоративной доске (100+ человек) и в агентском контуре это **очередь с конвоем блокировок**. Плюс `RETURNING last_number` означает, что конфликтные транзакции получают **разрывы в нумерации**.

**ФАКТ. Неатомарный захват заданий очереди.**
- `supabase/functions/enrich-task/index.ts:531-548`: `SELECT ... WHERE type='card' AND status='pending' ORDER BY scheduled_at LIMIT 1`, затем `UPDATE ... SET status='processing' WHERE id = job.id` — **без `AND status='pending'` в WHERE**, без `FOR UPDATE SKIP LOCKED`. Два параллельных вызова берут **одну и ту же** задачу.
- `supabase/functions/bot-notify/index.ts:95-110`: `getPendingJobs()` берёт 10 pending и `updateJobStatus(job.id,'processing')` — та же гонка. Далее обработка **строго последовательная** в цикле (`bot-notify/index.ts:68-73`).

**ВЫВОД.** Обе конструкции — классическая lost-update гонка с **дублированием работы**: два вызова Enrichment = два вызова NeuralDeep (платный LLM), два Telegram-сообщения пользователю. Сравните с корректным паттерном `FOR UPDATE SKIP LOCKED`, который в проекте **уже используется** в `ops_publisher_tick` (`071_outbox_wake.sql:55-63`) и `ops_reaper_tick` (`067_ops_reaper.sql:30-38`): в агентском контуре сделано правильно, в notification/enrichment-контуре — нет.

**ВЫВОД. Head-of-line blocking.** `enrich-task` обрабатывает `LIMIT 1` за вызов (пропускная способность = 1 задача на инвокацию), `bot-notify` — 10 задач последовательно, одна зависшая отправка в Telegram блокирует остальные 9 (per-job таймаута нет). `ORDER BY scheduled_at ASC` означает, что застрявшая задача в начале очереди блокирует весь хвост.

**ФАКТ. Нет диспетчера для `enrichment_queue` типа `card`.** `src/app/api/ai/create-task/route.ts:284-290` вставляет `{type:'card'}`, но grep по `/enrich-task` во всём репозитории (`src/**`, `supabase/**`) даёт **0 вызывающих** — единственные совпадения это комментарии в `supabase/functions/enrich-task/index.ts:6` и `130_repair_vector_search.sql:27`. Крона, вызывающего `/enrich-task`, нет.

**ВЫВОД.** Очередь `enrichment_queue` накапливает `pending`-card задания бесконечно. Это и функциональный разрыв, и **нагрузочный** фактор: partial-индекс `idx_enrichment_queue_scheduled (scheduled_at) WHERE status='pending'` (`001_init.sql:345-347`) растёт, и его используют `monitor-enrichment-queue` (каждые 10 мин, `001_init.sql:1635`) и `enrich-task`. Обход очереди деградирует линейно.

## 2.7. Cron-нагрузка

**ФАКТ.** Зарегистрировано `25 pg_cron-задач. Частота, потребители и состояние:

| Задача | Расписание | ФАКТ-ссылка | Потребитель | Состояние |
|---|---|---|---|---|
| `ops-publisher-tick` | **10 секунд** | `071_outbox_wake.sql:96` | `ops_publisher_tick` → `realtime.send` до 100 шт/тик | ✅ |
| `agent-runtime-sweep` | **30 секунд** | `091_agent_runtime.sql:226` | edge `agent-runtime`, `MAX_RUN_TIMEOUT_MS=150_000` | ✅ |
| `bot-notify-worker` | **1 минута** | `041_register_bot_notify_worker.sql:10` | edge `bot-notify`, 10 задач/мин | ✅ |
| `ops-reaper-tick` | **1 минута** | `067_ops_reaper.sql:87` (ручная регистрация) | `ops_reaper_tick(100)` | ✅ |
| `doc-process-tick` | **2 минуты** | `130_repair_vector_search.sql:83` | edge `doc-process`, soft-timeout 120 с | ✅ |
| `task-embed-sweep` | **5 минут** | `130_repair_vector_search.sql:60` | edge `task-embed`, NeuralDeep 60 RPM | ✅ |
| `pg-net-health-capture` | **15 минут** | `096_pg_net_health_monitoring.sql:100` | агрегаты по `net._http_response` | ✅ |
| `memory-consolidation` | **15 минут** | `001_init.sql:1614` | edge `/consolidate` | ❌ **функции нет** |
| `monitor-enrichment-queue` | **10 минут** | `001_init.sql:1635` | edge `/queue-monitor` | ❌ **функции нет** |
| `standup-dispatcher` | **1 минута** | `001_init.sql:1659` | edge `/standup-dispatcher` | ❌ **функции нет** |
| `check-anomalies-daily` | сутки | `001_init.sql:1685` | edge `/check-anomalies-daily` | ❌ **функции нет** |
| `auto-fail-locked-queue` | час | `001_init.sql:1651` | UPDATE `enrichment_queue` WHERE status='processing' AND locked_at < now()-2h | ⚠ нет индекса |
| `enrichment-failure-alert` | час | `001_init.sql:1695` | SELECT по `task_enrichments` WHERE failed_at > now()-1h | ⚠ нет индекса |
| `workspace-context-fallback` | час | `001_init.sql:1670` | INSERT `enrichment_queue` по `context_stale` | ✅ |
| `gc-*` (agent-events, enrichment-queue, ops-history, extension-tables, agent-tool-usage, orphan-attachments) | сутки | `001_init.sql:1624,1629`, `148`, `144`, `172`, `081` | DELETE-волны | ✅ |
| `duplicate-check` | — | `122_duplicate_check_worker.sql:182` | `process_duplicate_check` (SKIP LOCKED ✅) | ✅ |
| `bot-task-drafts-ttl`, `calendar-reminder-schedule`, `vector-repair` ×2, `agent-runtime-secret` | — | `036`, `149`, `130:60,83`, `092` | — | ✅ |

**ФАКТ.** В репозитории **9** Edge Functions: `task-search`, `task-embed`, `enrich-task`, `doc-rag`, `doc-process`, `calendar-sync`, `calendar-reminder`, `bot-notify`, `agent-runtime`. Функций `consolidate`, `queue-monitor`, `standup-dispatcher`, `check-anomalies-daily` нет. **ДОП.** Проверить в Supabase Dashboard, не развёрнуты ли они вне репозитория.

**ВЫВОД.** 4 задачи ходят в 404 — суммарно ≈ **95 HTTP-вызовов в сутки** в пустоту. Побочный эффект — рост `net._http_response` (именно его здоровье мониторит `096_pg_net_health_monitoring.sql`), а также «шум» в метрике `failed_responses` (`096:64-70`), из-за чего реальные сбои `pg_net` сложнее заметить.

**ВЫВОД. Перекрытие инвокаций.** `agent-runtime-sweep` вызывается каждые 30 с, а `agent-runtime` допускает `MAX_RUN_TIMEOUT_MS = 150_000` (`supabase/functions/agent-runtime/index.ts:36-37`) → инстансы накладываются до 5-кратного. `doc-process-tick` каждые 2 мин при soft-timeout 120 с (`supabase/functions/doc-process/index.ts:66`) → наложение до 2-кратного. В обоих случаях атомарность обеспечена на уровне UPDATE (`130_repair_vector_search.sql:90-91` отмечает `UPDATE ... WHERE status='pending'`), поэтому дублирования работы нет, но **внешние лимиты** (NeuralDeep 60 RPM, `130_repair_vector_search.sql:52-54`) расходуются впустую.

**ВЫВОД. Планировщик pg_cron как источник head-of-line blocking.** `pg_cron.max_running_jobs` по умолчанию — 5. При 25 задачах, из которых 4 имеют интервал ≤30 с и 2 могут работать дольше интервала, реальная параллельность ограничена 5 слотами: если `agent-runtime-sweep` занял слот на 150 с, он вытесняет остальные. **ДОП.** Проверить фактическое значение `cron.max_running_jobs` в живой БД.

## 2.8. Внешние лимиты (ФАКТ из кода/комментариев)

| Лимит | Значение | ФАКТ |
|---|---|---|
| NeuralDeep embeddings | **60 RPM общий** на холодный контур и `task-embed` | `130_repair_vector_search.sql:52-54` |
| `task-embed` пакет | 10 задач, 400 мс пауза, ≤100 задач/запуск | `supabase/functions/task-embed/index.ts:41-45` |
| `doc-process` | до 120 с, 10 задач/запуск | `supabase/functions/doc-process/index.ts:62-67` |
| `task-search` | embedding-кэш 200 записей / 10 мин | `supabase/functions/task-search/index.ts:34-38` |
| Telegram Bot API | отправка последовательная, без per-job таймаута | `supabase/functions/bot-notify/index.ts:68-73` |

**ВЫВОД.** При 5 000 пользователях холодный контур упрётся в **60 RPM NeuralDeep**, а не в БД: даже 100 задач/мин требуют `100 вызовов/мин > 60. Это отдельный потолок роста, не связанный с Postgres.

---

# 3. Вердикт по масштабам

| Масштаб | Вердикт | Что именно упирается | Порог поломки |
|---|---|---|---|
| **500 одновременных** | **⚠️ Условно выдержит** | 1) Пул PostgREST (нужно 6-9 соединений, лимит `10) — впритык; 2) view-сканы по `tasks` (42/с × 100-200 мс) — постоянная задержка; 3) **3 МБ payload** `GET /api/tasks` на мобильном; 4) дефолтный `maxDuration` 10-15 с — риск таймаута | Уже при 500 виден деградационный пол: latency p95 растёт из-за seq scan `tasks` в `orphan_blockers` |
| **1 000 одновременных** | **❌ Не выдержит** без P0-правок | **Пул PostgREST**: требуется 13-20 соединений при `pool_size`=10 → лавина в пуле; **IN-list `.in('task_id', taskIds)`** на `1 000 UUID ≈ 37 КБ в query string → риск 414/400 у PostgREST/прокси; broadcast-амплификация при 10 мутациях/мин → ≈1 667 DB-запросов/с | Ломается на `600-800 пользователях при текущем `Promise.all`-профиле |
| **5 000 одновременных** | **❌ Не выдержит категорически** | Одновременно: (а) **30 МБ** payload `GET /api/tasks` без пагинации; (б) IN-list `185 КБ → гарантированный 414; (в) broadcast-амплификация: 1 мутация → 5 000 × 10 запросов; (г) Realtime-соединения и сообщения — тарифный потолок; (д) 60 RPM NeuralDeep; (е) дефолтный `maxDuration` | Не проходит ни один пункт: нужна смена модели (пагинация + push-модель + агрегаты), а не тюнинг |

**ВЫВОД о главном потолке.** При 1 000 и 5 000 пользователях первым упирается **не Postgres, а пул соединений PostgREST и объём данных, пересылаемых через него**. Postgres остаётся сравнительно спокойным: view-сканы — это CPU и I/O на стороне БД, но при 10 соединениях и 5 000 задачах каждый scan стоит 100-200 мс, а не секунды.

**ВЫВОД о Vercel.** `vercel.json` не задаёт ни `functions`, ни лимитов concurrency, ни `maxDuration` (кроме дефолтов Next.js). Если план — **Hobby**, лимит одновременных serverless-инвокаций на деплой — **12**, и тогда 12 параллельных `flow/metrics` дают **120 одновременных запросов к PostgREST** при пуле в 10 → 92% времени в очереди. Это делает потолок в **`100-150 одновременных пользователей** независимо от мощности БД. **ДОП — критично:** тариф Vercel в репозитории не зафиксирован; без него вердикт по абсолютным цифрам условен. Всё выше справедливо при **Pro/Enterprise (лимит concurrency ≥ 1000)**.

---

# 4. Структурные риски

## 4.1. RLS: индексоразрушающие политики (проверено по миграциям)

**ФАКТ.** Финальное состояние tenant-политик задаёт миграция `109_private_rls_helpers_and_policy_fix.sql`: все они переведены на хелперы схемы `onitask_private` (owner = postgres, BYPASSRLS), созданной с `SET search_path = ''` (`109:9-25`).

**ФАКТ.** `onitask_private.user_workspace_ids()` (`109:11-25`) фильтрует **только** по `w.source_id = auth.uid()::text AND w.is_active = true` — без `workspace_id`.

**ФАКТ.** `001_init.sql:100-104` создаёт `UNIQUE (workspace_id, source_id)` и `idx_workers_source_id (workspace_id, source_id)`. Миграция `106_advisor_security_performance_hardening.sql:24` **удаляет** `idx_workers_source_id` как «дубликат уникального индекса».

**ФАКТ.** Уникального индекса с **лидирующей колонкой `source_id`** в проекте нет: полный перечень индексов `workers` по миграциям — `001_init.sql:100` (UNIQUE workspace_id+source_id), `001_init.sql:103` (workspace_id), `001_init.sql:104` (workspace_id, source_id — удалён в 106), `008:606` (workspace_id, role, is_active), `080:31` (workspace_id), `074:47` (moved_by — на другой таблице).

**ВЫВОД.** Запрос `WHERE source_id = <uid> AND is_active` **не может использовать ни один существующий индекс `workers`** → **seq scan по `workers`**. Поскольку `user_workspace_ids()` входит в `IN (SELECT ...)` во всех tenant-политиках, любая оценка политики на строке тянет full scan `workers`. При числе workspaces, сопоставимом с числом пользователей (5 000 досок × 5-10 участников), `workers` — это 25-50 тыс. строк, и seq scan выполняется на каждую строку результата.

**ФАКТ.** `113_task_write_permissions.sql:41-100` — `can_edit_task`/`can_delete_task` содержат **два коррелированных подзапроса к `workers`** плюс `is_workspace_admin` (ещё один EXISTS по `workers`) → **3 обращения к `workers` на строку**.

**ФАКТ.** Политика UPDATE вызывает `can_edit_task` **и в USING, и в WITH CHECK** (`113:124-140`) → на каждую изменяемую строку — до 6 обращений к `workers`.

**ВЫВОД (масштабирование).** Если горячий путь когда-либо переедет на anon+RLS (рекомендуемый долгосрочный манёвр — он убирает service_role из роутов), политики станут **квадратичными по числу задач workspace**.

**ВЫВОД (граница актуальности).** Повторю: сейчас эти политики **не на горячем пути**, т.к. API работает через service_role (`lib/supabase.ts:41-53`). Риск латентный и ограничен по времени только политикой проекта, а не архитектурой.

**ФАКТ.** `workspace_id IN (SELECT onitask_private.user_workspace_ids())` — форма, при которой Postgres **инлайнит** SRF в полу-join (`109:13-25` — `LANGUAGE sql STABLE`) → планировщик строит hash semi-join по `workers`. Это лучше, чем N-кратный вызов, но **не устраняет** seq scan по `workers` из-за отсутствия индекса с лидирующим `source_id`.

**ФАКТ.** `112_rls_phase2_cleanup.sql:22-60` — на `public.get_my_workspace_ids`/`is_workspace_admin`/`is_workspace_owner` отозван EXECUTE у `PUBLIC, anon`; они остались как «совместимая точка входа для service_role» (`112:26-30`). `108_scope_rls_helper_execute.sql` даёт EXECUTE `authenticated` на `public.*`-хелперы, `109` — на `onitask_private.*`. Дублирующий API хелперов без нужды — риск дрейфа политик (два разных набора функций).

## 4.2. Отсутствующие индексы на горячих путях

| Таблица / запрос | Нужный индекс | Статус | ФАКТ-ссылка |
|---|---|---|---|
| `tasks` ORDER BY `updated_at` DESC (`GET /api/tasks`) | `(workspace_id, updated_at DESC)` WHERE `is_inbox=false` | **❌ отсутствует** | Запрос: `src/app/api/tasks/route.ts:72-79`; индексы tasks: `001_init.sql:237-267` |
| `tasks` WHERE `is_blocked = true` (`orphan_blockers`) | `(workspace_id) WHERE is_blocked=true` | **❌ отсутствует** | `001_init.sql:1476-1497`; есть только `idx_tasks_needs_human` (partial, другой предикат) `001_init.sql:250-252` |
| `tasks` LEFT JOIN с OR по `assigned_to`/`reviewer_id` (`attention_risk_pulse`) | переписывание запроса | **⚠ BitmapOr, неэффективно** | `001_init.sql:1222-1290` |
| `task_enrichments` WHERE `enrichment_status='failed' AND failed_at > now()-1h` | `(enrichment_status, failed_at)` | **❌ отсутствует** | Крон: `001_init.sql:1695`; индексы только `task_id` UNIQUE и `workspace_id` (`008:26`, `106:11`) |
| `enrichment_queue` WHERE `status='processing' AND locked_at < now()-2h` | partial `(locked_at) WHERE status='processing'` | **❌ отсутствует** | Крон: `001_init.sql:1651`; индексы `001_init.sql:345-360` |
| `workers` WHERE `source_id = X` (RLS-хелпер + все проверки членства) | `(source_id)` или `(source_id, is_active)` | **❌ удалён в 106** | `106:24`; `001_init.sql:100-104` |
| `task_column_history` по `.in('task_id', ...)` + from/to column | `(task_id, moved_at, from_column, to_column)` | ✅ есть | `001_init.sql:316-317` — проблема только в размере IN-списка |
| `task_column_history` WHERE `moved_at >= CURRENT_DATE` (`attention_risk_pulse`) | `(moved_at)` | ✅ есть | `001_init.sql:313-314`, `(moved_by, moved_at)` `001_init.sql:319-320` |

**ФАКТ.** `GET /api/tasks` использует `count: 'exact'` (`src/app/api/tasks/route.ts:72`) → PostgREST выполняет **дополнительный `COUNT(*)`** по тому же предикату. Для 5 000 задач это ещё один полный скан.

## 4.3. Неограниченные запросы

| Место | Проблема | ФАКТ |
|---|---|---|
| `GET /api/tasks` | нет `limit`, нет `offset`/`cursor`, `select('*')` | `src/app/api/tasks/route.ts:72-79` |
| `POST /api/flow/metrics` | `tasks` без `limit`; `.in('task_id', taskIds)` без батча | `src/app/api/flow/metrics/route.ts:82, 112-121` |
| `POST /api/workspaces/board-counts` | `tasks` по всем workspace без `limit` | `src/app/api/workspaces/board-counts/route.ts:74-80` |
| `POST /api/tasks` | `tasks` без `limit` | `src/app/api/tasks/route.ts:139-145` |
| `enrich-task` | `.limit(1)` — обратная проблема (пропускная способность) | `supabase/functions/enrich-task/index.ts:531-537` |

**ВЫВОД.** Пять из шести «горячих» запросов возвращают **полную таблицу раздела**. Это работает при 50 задачах и ломается при 5 000 — не деградацией, а ростом объёма.

## 4.4. N+1 и стоимость SQL-функций

**ФАКТ.** В API-слое N+1 **исправлен**: `enrichTaskRowsBatch` заменяет 2×N одиночных запросов на 2 групповых (`src/app/api/tasks/route.ts:100-103`) — явный комментарий в коде: `"Batch enrichment (N+1 fix)"`.

**ФАКТ.** В SQL-слое стоимость растёт на строку результата:
- `orphan_blockers` (`001_init.sql:1476-1497`) — seq scan `tasks` по `is_blocked` + `NOT EXISTS` с джойном на `task_relations` **на каждую строку**;
- `attention_risk_pulse` (`001_init.sql:1222-1290`) — `LEFT JOIN tasks` с OR-условием по `assigned_to`/`reviewer_id` (индексы есть, но BitmapOr по двум разным колонкам);
- `trg_cascade_unblock` (`001_init.sql:1565`) — UPDATE по downstream-задачам на каждое изменение колонки;
- `ops_lease` (`062_ops_rpc.sql:96-140`) — 3-4 UPDATE/INSERT внутри одной транзакции на одну забранную задачу (by design: атомарная выдача).

**ВЫВОД.** Самая дорогая view-строка — `attention_risk_pulse`: она вызывается и в `flow/metrics`, и в усечённом виде в `board-counts`, и считается **на каждый запрос** без кэша.

## 4.5. Отсутствие кэш-слоя

**ФАКТ.** Серверного кэша для read-моделей нет: `flow/metrics` (`src/app/api/flow/metrics/route.ts:70`) и `board-counts` (`src/app/api/workspaces/board-counts/route.ts:69`) каждый раз пересчитывают агрегаты с нуля. Внутри `flow/metrics` есть лишь `cache_ttl: { columns: 5, workers: 60, alerts: 60 }` в **ответе** (`src/app/api/flow/metrics/route.ts:40-42`) — это метаданные для клиента, а не серверный кэш.

**ФАКТ.** Единственные кэши — in-memory на инстансе лямбды: `lib/taskEnrichment.ts:46-50` (без TTL, без лимита размера — риск утечки памяти и вечного stale) и `supabase/functions/task-search/index.ts:34-38` (200 записей / 10 мин).

**ФАКТ.** Клиентский React Query: `refetchInterval: 60_000` для `board-counts` (`src/hooks/useBoardCounts.ts:34`) — даже без активности пользователя система делает 1 запрос/мин/клиент.

**ВЫВОД.** 5 000 простаивающих клиентов = 5 000 × 10 DB-запросов/мин = **≈833 запроса/с** вхолостую, только из-за polling-а.

## 4.6. Runtime-конфигурация и деплой

**ФАКТ.** `vercel.json:5` — `"regions": ["dub1"]` (Дублин). `next.config.ts` не задаёт стратегию кэширования данных; в `vercel.json` есть Cache-Control только для статики (`vercel.json:31-48`), для API-роутов — нет. `maxDuration` задан только для 2 роутов.

**ФАКТ.** `supabase/config.toml` — **все** Edge Functions имеют `verify_jwt = false` (`config.toml:10-30`). Аутентификация — внутри функции (vault-секрет / `SB_SERVICE_ROLE_KEY`).

**ВЫВОД.** Регион `dub1` + неизвестный регион Supabase → если БД в `eu-central-1`/`us-east`, каждый round-trip добавляет 80-120 мс. При 8-16 round-trip-ах на запрос (`flow/metrics`) это **+0.6-1.9 с** чистой сетевой задержки. **ДОП:** проверить регион Supabase-проекта.

**ВЫВОД.** `verify_jwt = false` на всех Edge-функциях означает, что защита целиком в коде функций. `bot-notify` реализует `timingSafeCompare` с vault-секретом (`supabase/functions/bot-notify/index.ts:36-59`) — корректно. `task-embed` (`config.toml:14-18`) — **без собственной аутентификации**, по прямому признанию в комментарии: `verify_jwt=false` + отсутствие проверки = публично вызываемая функция, запускающая платные эмбеддинги. Это одновременно нагрузочный (DoS) и финансовый риск.

---

# 5. Топ-10 структурных рисков

| # | Риск | Severity | ФАКТ-ссылка | Последствие под нагрузкой |
|---|---|---|---|---|
| 1 | **Нет пагинации + `select('*')` (включая `embedding vector(1024)`) в `GET /api/tasks`** | **Critical** | `src/app/api/tasks/route.ts:72`; `001_init.sql:184-267` | 3 МБ @500, 30 МБ @5000; COUNT+scan без `limit` |
| 2 | **`Promise.all` из 10 (metrics) / 8 (board-counts) запросов, 4-5 из них — view-сканы по `tasks`** | **Critical** | `src/app/api/flow/metrics/route.ts:70-95`; `src/app/api/workspaces/board-counts/route.ts:69-101` | Исчерпание пула PostgREST; O(задачи) на каждый запрос |
| 3 | **Broadcast на общий канал `flowboard-metrics` → каждый клиент перезапрашивает board-counts** | **Critical** | `src/app/api/tasks/[id]/route.ts:347,484`; `src/lib/realtime/tasks.ts:201` | 1 мутация → N × 10 DB-запросов (50 000 при N=5000) |
| 4 | **IN-list `.in('task_id', taskIds)` без батча/лимита** | **Critical** | `src/app/api/flow/metrics/route.ts:112-121` | `37 КБ @1000 задач, `185 КБ @5000 → 414/400 у PostgREST/прокси |
| 5 | **Нет rate limit / backpressure на публичных read-роутах** | **High** | `src/app/api/workspaces/[id]/invite/route.ts:12` (единственный TODO) | Retry-цикл одного клиента умножает нагрузку без предела |
| 6 | **Неатомарный захват заданий очередей (enrich-task, bot-notify)** | **High** | `supabase/functions/enrich-task/index.ts:531-548`; `supabase/functions/bot-notify/index.ts:95-110` | Дублирующая обработка: двойные LLM-вызовы, двойные Telegram-сообщения |
| 7 | **Нет диспетчера `enrichment_queue` типа `card` → очередь растёт бесконечно** | **High** | `src/app/api/ai/create-task/route.ts:284-290`; grep `/enrich-task` = 0 вызывающих | Рост partial-индекса и стоимости `monitor-enrichment-queue`; функциональный разрыв |
| 8 | **Нет индекса `workers(source_id)` + `can_edit_task` с 3 подзапросами на строку** | **High** | `106:24`; `113:41-100`; `001_init.sql:100-104` | Seq scan `workers` на каждую оценку политики; латентно, но ломает переход на RLS |
| 9 | **4 крона на несуществующие Edge Functions** | **Medium** | `001_init.sql:1614,1635,1659,1685`; `supabase/functions/` (9 файлов) | `95 мусорных HTTP/сутки, шум в `failed_responses` (`096`) |
| 10 | **Single-writer нумерации задач + перекрытие cron-инвокаций** | **Medium** | `001_init.sql:613-630`; `supabase/functions/agent-runtime/index.ts:36-37` vs `091_agent_runtime.sql:226` | Конвой блокировок в больших досках; ×5 перекрытие agent-runtime |

**Дополнительные (вне топ-10, но фиксирую):**
- **11.** Нет индекса на `tasks(updated_at)` → sort в горячем запросе (`src/app/api/tasks/route.ts:76`).
- **12.** `orphan_blockers` → seq scan `tasks` по `is_blocked` (`001_init.sql:1476-1497`).
- **13.** `enrichment-failure-alert` и `auto-fail-locked-queue` → seq scan без индекса (`001_init.sql:1651,1695`).
- **14.** `verify_jwt = false` + отсутствие аутентификации в `task-embed` (`supabase/config.toml:14-18`) → платный DoS-вектор.
- **15.** Кэши без TTL/лимита размера в `lib/taskEnrichment.ts:46-50`.
- **16.** Триггерное удвоение записи в `tasks` (version + embedding) → CAS-конфликты агентского контура (`src/app/api/ai/create-task/route.ts:270-273`).
- **17.** `maxDuration` не задан на тяжёлых роутах → риск обрыва на дефолтных 10-15 с.

---

# 6. Roadmap укрепления

## P0 — блокирующие (без них 1 000 пользователей недостижимы)

| # | Действие | Труд | Ожидаемый эффект | Основание |
|---|---|---|---|---|
| **P0-1** | Пагинация + column whitelist в `GET /api/tasks`: убрать `embedding`/`metadata` из `select`, ввести `limit` (по умолчанию 50) + курсор по `(updated_at, id)`; `count` — отдельный лёгкий запрос или `estimate` | **S** | Убирает 3-30 МБ payload и COUNT-скан; делает 500/1000/5000 сопоставимыми по стоимости чтения | Риск #1, §4.3 |
| **P0-2** | Индексы: `(workspace_id, updated_at DESC, id) WHERE is_inbox=false` на `tasks`; `(workspace_id, column)`; `(workspace_id) WHERE is_blocked=true`; `(source_id, is_active)` на `workers` | **S** | Убирает sort в горячем SELECT и seq scan `workers`; восстанавливает индекс, удалённый в `106` | §4.2, §4.1 |
| **P0-3** | **Серверный кэш read-моделей**: материализованная таблица агрегатов (`tasks`→`column`, `assigned_to`, риски) с обновлением по триггеру + `REFRESH CONCURRENTLY`; `flow/metrics` и `board-counts` читают из неё | **L** | Убирает 4-5 view-сканов из горячего пути → −80% DB round-trips на метриках; снимает главный потолок §3 | Риск #2, §4.5 |
| **P0-4** | **Атомарный захват очередей** через SQL-функции: `UPDATE ... WHERE id IN (SELECT id ... FOR UPDATE SKIP LOCKED) RETURNING`; перевести `enrich-task` и `bot-notify` на неё; в `bot-notify` — параллельная обработка с per-job таймаутом | **M** | Убирает дубликаты (двойные LLM-вызовы/сообщения) и head-of-line blocking; паттерн уже есть в `071`/`067` | Риск #6, §2.6 |
| **P0-5** | **Rate limit + backpressure** на `/api/tasks`, `/api/flow/metrics`, `/api/workspaces/board-counts` (token bucket per user/workspace на edge) + лимит concurrency на Vercel | **S** | Ограничивает мультипликатор нагрузки; защищает от retry-лавины | Риск #5 |
| **P0-6** | **Убрать 4 крона на несуществующие функции**; добавить диспетчер для `enrichment_queue` типа `card` (или удалить тип и очередь) | **S** | −95 мусорных HTTP/сутки; останавливает бесконечный рост `pending`-очереди | Риски #7, #9 |
| **P0-7** | **Ограничить `.in('task_id', ...)`** — батчить по ≤500 id или заменить на join-RPC | **S** | Снимает 414/400 при 1000+ задач | Риск #4 |
| **P0-8** | Задать `maxDuration` (30-60 с) на `flow/metrics`, `board-counts`, `tasks`; **зафиксировать тариф Vercel** в репозитории; свести регион Vercel с регионом Supabase | **S** | Снимает неявный 10-15 с потолок; фиксирует главный неизвестный §3 | §3, §4.6 |

## P1 — необходимы для 5 000

| # | Действие | Труд | Ожидаемый эффект | Основание |
|---|---|---|---|---|
| **P1-1** | **Пер-воркспейсные каналы broadcast** (`flowboard-metrics-{ws}`) вместо общего; убрать дублирующий `postgres_changes`-канал `global-tasks-{ws}` (он всё равно не доставляет — `076:22`) | **M** | −O(N) broadcast-амплификации; снимает 50 000 запросов на 1 мутацию | Риск #3 |
| **P1-2** | Переписать `attention_risk_pulse` без OR-условия JOIN (два UNION ALL или MATERIALIZED VIEW); добавить индексы под остальные view-ы | **M** | Убирает O(задачи×работники) из метрик | §4.2, §4.4 |
| **P1-3** | **Перевести клиент на Supabase Auth JWT** вместо initData → рабочие `postgres_changes` и снятие service_role с роутов; параллельно — инлайн-хелперы RLS вместо коррелированных подзапросов | **L** | Разблокирует realtime-доставку, убирает O(N²) RLS, снимает доверие к service_role на публичных роутах | §4.1, §1.2 |
| **P1-4** | Убрать `select('*')` во всех route-ах, где есть `embedding`; вынести вектор в отдельную таблицу `task_embeddings` | **S** | −4 КБ на строку на проводе | Риск #1 |
| **P1-5** | Устранить двойную запись в `tasks` (version + embedding) — вынести version в отдельный CAS-счётчик или триггер с проверкой `OLD.version` | **M** | Чинит подтверждённые CAS-конфликты агентского контура, снижает write-amplification | §2.4, Риск #16 |
| **P1-6** | Заменить `next_task_number` на per-workspace `SEQUENCE`/advisory-lock без конфликта строки | **M** | Снимает single-writer конвой | Риск #10 |
| **P1-7** | Аутентификация `task-embed` (vault-секрет, как у `bot-notify`); сузить `verify_jwt=false` там, где возможно | **S** | Закрывает платный DoS-вектор | Риск #14 |

## P2 — эксплуатационные

| # | Действие | Труд | Ожидаемый эффект |
|---|---|---|---|
| **P2-1** | Нагрузочные тесты k6/Artillery в CI с профилями 500/1000/5000, фиксацией p95/p99 по каждому роуту и числа запросов к БД на запрос | **M** | Превращает §3 из статической оценки в измеряемый факт |
| **P2-2** | Метрики: round-trips per request, глубина пула PostgREST, latency по route, размер payload, длины очередей (`enrichment_queue`, `dispatch_outbox`, `telegram_message_queue`) | **M** | Раннее обнаружение исчерпания пула до деградации UX |
| **P2-3** | Retry/backoff + jitter в `bot-notify`; вынести отправку Telegram в отдельного воркера с приоритетной очередью | **M** | Снимает head-of-line blocking в доставке уведомлений |
| **P2-4** | Debounce/coalesce событий: агрегировать broadcast-события и отдавать клиенту один «снимок» вместо N инвалидаций | **M** | −80% запросов board-counts при серии изменений |
| **P2-5** | Read-реплика / Supabase Analytics для метрик; вынос cold-path (enrichment, embeddings) в отдельную очередь/проект | **L** | Разделение hot/cold контуров |
| **P2-6** | Регламент: контроль `cron.max_running_jobs`, TTL на всех in-memory кэшах, обязательный `maxDuration` на всех route-ах | **S** | Профилактика повторения текущего класса дефектов |

---

# 7. Что нужно проверить в живом окружении (ДОП.)

Эти данные **не выводятся** из репозитория и напрямую меняют вердикт §3:

1. **Тариф Vercel** (Hobby = 12 одновременных serverless-инвокаций на деплой → потолок `100-150 пользователей; Pro = 1000).
2. **Регион Supabase-проекта** относительно `dub1` → добавляет 80-120 мс на каждый round-trip.
3. **Размер инстанса БД** (`max_connections`, `shared_buffers`) и фактический `pool_size` PostgREST.
4. **`cron.max_running_jobs`** в живой БД.
5. **Развёрнуты ли `/consolidate`, `/queue-monitor`, `/standup-dispatcher`, `/check-anomalies-daily`** в Supabase Dashboard (в репозитории их нет).
6. **Фактические `EXPLAIN ANALYZE`** для: `GET /api/tasks` (500/1000/5000 задач), `attention_risk_pulse`, `orphan_blockers`, `SELECT * FROM workers WHERE source_id = ...`.
7. **Тарифные лимиты Supabase Realtime** (соединения, сообщений/с) и тариф NeuralDeep.
8. **Число строк в `tasks`, `task_events`, `enrichment_queue`, `task_column_history`** — от этого напрямую зависят оценки §2.3.

---

# 8. Итог

**ФАКТ.** Архитектура спроектирована аккуратно на уровне изоляции тенантов (приватные RLS-хелперы, `SET search_path=''`, service-only очереди, `SKIP LOCKED` в агентском контуре) и корректно на уровне N+1 в API-слое.

**ФАКТ.** Узкие места лежат в трёх местах, и все три — следствие отсутствия **пагинации**, **кэш-слоя** и **ограничения длины запросов**:
1. read-путь отдаёт полные разделы (`GET /api/tasks`, `flow/metrics`, `board-counts`);
2. агрегаты пересчитываются на каждый запрос вместо чтения из подготовленного снимка;
3. broadcast-амплификация превращает одну мутацию в O(N) волну чтений.

**ВЫВОД.** **500** пользователей — на грани (узкое место: пул PostgREST + view-сканы + 3 МБ payload). **1 000** — не выдержит без P0-правок (узкое место: пул соединений + 414 на IN-list). **5 000** — не проходит ни один сценарий и требует смены модели (пагинация + push вместо pull + материализованные агрегаты), а не тюнинга.

**ВЫВОД.** Стоимость «дотянуть до 1 000» — **M** (P0-1…P0-8, доминируют P0-3 и P0-4). Стоимость «дотянуть до 5 000» — **L** и требует P1-1/P1-3/P1-4 + P2-1/2/5.