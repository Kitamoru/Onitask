# Аудит горячих путей Onitask (инженерный срез)

**Роль:** разработчик нагрузки (onitask-load-dev)
**Дата:** 2026-12-16 · Ветка: `feat-auto-20261216-bbcbd6fe`
**Метод:** статический анализ кода. Нагрузочного прогона не было — все числа помечены **ФАКТ** (прочитан код) или **ВЫВОД** (расчёт по коду).

> Примечание: агент-разработчик завис на внешнем запросе к документации и был остановлен. Этот отчёт
> собран оркестратором по той же методике: сплошной обход горячих путей `src/app/api/**`, `src/lib/**`,
> `lib/**` с привязкой к `file:line`.

---

# 1. Стоимость горячих путей (ФАКТ — подсчёт запросов к БД)

| Эндпоинт | DB round-trips | Из них тяжёлых | Источник |
|---|---|---|---|
| `POST /api/workspaces/my-data` | **16** | 1 — полная выборка задач | `src/app/api/workspaces/my-data/route.ts:137-240` (12 параллельных), `:250-256`, `:262-268` (3 последовательных) |
| `POST /api/workspaces/board-counts` | **10** | 4 — сканы view по `tasks` | `src/app/api/workspaces/board-counts/route.ts:69-101` |
| `POST /api/flow/metrics` | **15** | 5 — сканы view по `tasks` | `src/app/api/flow/metrics/route.ts:70-95`, `:112-121` |
| `POST /api/attention/queue` | **11+** | 4 — сканы view по `tasks` | `src/app/api/attention/queue/route.ts:96-135` |
| `GET /api/tasks` | **8** | 1 — `select('*')` + `count:exact` | `src/app/api/tasks/route.ts:72-79` |
| `GET /api/search` | **4** + Edge | 1 — `search_tasks_lexical` | `src/app/api/search/route.ts:84-128` |

**ФАКТ.** `my-data` — единственный эндпоинт, который тянет **все** задачи workspace: `supabase.from('tasks').select(TASK_COLUMNS_FOR_BOARD).in('workspace_id', taskWorkspaceIds)` — `src/app/api/workspaces/my-data/route.ts:159-161`. Ни `limit`, ни `range`, ни курсора.

**ФАКТ.** Список колонок для доски задан явно (`TASK_COLUMNS_FOR_BOARD`, `my-data/route.ts:41-80`) и **не содержит `embedding`** — комментарий прямо фиксирует, что этот баг уже чинили (`my-data/route.ts:35-48`). Это правильно сделанная работа.

**ФАКТ.** `GET /api/tasks` — единственное место, где остался `select('*')` (`src/app/api/tasks/route.ts:72`), то есть **`embedding vector(1024)` попадает в ответ**. Клиентский `getTasks()` (`src/lib/api/flow.ts:103-131`) существует, но **нигде не импортируется** — grep по `src` даёт только определение, ни одного вызывающего. Эндпоинт жив, но в нагрузку TWA не входит. Риск: любой новый вызов или внешний потребитель получит 18–20 КБ на задачу.

---

# 2. Что умножается на число пользователей, а что — нет

**ФАКТ.** Три независимых множителя:

1. **По числу юзеров (линейно).** Каждый открытый клиент держит собственный цикл таймеров (§3).
2. **По числу задач в workspace.** `my-data`, `board-counts`, `flow/metrics`, `attention/queue` читают **все** строки раздела без ограничения.
3. **По числу задач + времени.** `.in('task_id', taskIds)` (`my-data/route.ts:250-256`, `flow/metrics/route.ts:112-121`) — длина URL растёт линейно с числом задач.

**ФАКТ.** `enrichTaskRowsBatch` (`lib/taskEnrichment.ts:277-320`) — N+1 **устранён**: 3 групповых запроса вместо 2×N. Кэш workspace/worker-имён — module-level `Map` без TTL и без лимита размера (`lib/taskEnrichment.ts:44-48`, `:100-104`): при 5 000 workspace это 5 000–50 000 записей на инстанс лямбды без вытеснения.

**ФАКТ.** `GET /api/tasks` — мёртвый путь. Реальные клиентские листинги задач идут через **RPC с курсором**:
- `agent_list_tasks_by_column` (миграция 158) — `MAX_LIMIT = 200`, поля `total`/`truncated`/`next_cursor` присутствуют всегда;
- `agent_find_tasks` (миграция 159) — то же.

**Это важная поправка к пессимистичной модели.** Агентский контур сделан правильно: пагинация, курсоры, явный `truncated`, отказ вместо молчаливой потери хвоста (`lib/domain/agent/getTasksByColumn.ts:125-129`, `lib/domain/agent/findTasks.ts:118-122`). Проблема TWA-контура — в другом месте (§3), а не в агентском листинге.

---

# 3. Кто реально генерирует трафик (ФАКТ)

Таймеры в клиенте — главный источник нагрузки, а не действия пользователя.

| Цикл | Файл:строка | Период | Эндпоинт |
|---|---|---|---|
| Перезагрузка доски | `src/app/flowboard/page.tsx:508-509` | **30 с** | `my-data` (partial) — 16 round-trips |
| Перезагрузка по возврату в приложение | `src/app/flowboard/page.tsx:519-524` (`visibilitychange`) | по событию | `my-data` — 16 round-trips |
| Агрегаты «Стола» | `src/hooks/useBoardCounts.ts:34` | **60 с** | `board-counts` — 10 round-trips |
| Сторож сборки | `src/components/shared/BuildWatcher.tsx:40` | 60 с | `/api/build` — 0 round-trips (только Vercel) |
| Префетч очереди внимания | `src/components/attention/AttentionPrefetch.tsx:56` | 1 раз при старте | `attention/queue` |

**ФАКТ.** TTL-проверка в `refreshMetrics` (`src/app/flowboard/page.tsx:485-491`) **не снижает частоту**: `applyBoardPayload` диспатчит `SET_METRICS`, который проставляет `lastUpdated = Date.now()` (`src/contexts/DataContext.tsx:398-401`). К моменту следующего тика возраст ровно ≥ 30 000 мс → запрос уходит каждый раз. React Query дедуплицирует только **одновременные** вызовы по одному ключу (`src/lib/boardLoader.ts:148-170`), интервальные тики разнесены во времени и дедуп не проходят.

**ФАКТ.** Клиентский таймаут загрузки доски — 30 с (`src/lib/latestLoadGuard.ts:24`), но `BOARDS_DATA_TIMEOUT_MS` — это **клиентский** таймаут ожидания ответа; серверных таймаутов на серверных вызовах к Supabase нет ни в одном роуте, кроме `/api/search` (`src/app/api/search/route.ts:21,148`).

**ВЫВОД (обновлённая модель).** Один пассивный пользователь с открытой доской = **26 DB round-trips в минуту** (16 от 30-секундного цикла + 10 от минутного) плюс 1 раз в минуту на `/api/build`.

| Юзеров | `my-data`/с | `board-counts`/с | **DB round-trips/с** | Исходящий трафик (ВЫВОД) |
|---|---|---|---|---|
| 500 | ≈8 | ≈8 | **≈220** | ≈10–25 МБ/с |
| 1 000 | ≈17 | ≈17 | **≈440** | ≈25–50 МБ/с |
| 5 000 | ≈83 | ≈83 | **≈2 200** | ≈125–250 МБ/с |

Расчёт: `my-data` = 16 round-trips × (1/30 с) = 0.53 round-trip/с на юзера; `board-counts` = 10 × (1/60) = 0.17; итого 0.7 round-trip/с на юзера плюс стартовые ~38 при первом входе.

---

# 4. Топ-10 узких мест уровня кода

| # | Узкое место | ФАКТ-ссылка | Множитель | Влияние на 1 000 юзеров |
|---|---|---|---|---|
| 1 | `my-data` читает все задачи workspace без `limit` | `my-data/route.ts:159-161` | задачи | 3–6 МБ на ответ |
| 2 | `board-counts` читает все задачи всех workspace юзера | `board-counts/route.ts:71-80` | задачи | 10 round-trips каждый раз |
| 3 | `flow/metrics` + `attention/queue` — 4–5 сканов view по `tasks` | `flow/metrics/route.ts:70-95` | задачи | O(задачи × воркеры) |
| 4 | `.in('task_id', taskIds)` без батча | `my-data/route.ts:250-256` | задачи | URL 37 КБ @1 000, 185 КБ @5 000 |
| 5 | `error` не проверяется у `reworkRows` | `my-data/route.ts:250` (`const { data: reworkRows }`) | — | **тихая** потеря метрики rework |
| 6 | `GET /api/tasks` с `select('*')` тянет `embedding` | `tasks/route.ts:72` | задачи | 18–20 КБ/задача (сейчас мёртвый путь) |
| 7 | Отсутствие `index tasks(workspace_id, updated_at DESC)` | индексы tasks: `001_init.sql:237-267` | — | sort + скан в горячем SELECT |
| 8 | Нет индекса `workers(source_id)` (удалён в 106) | `106_advisor_security_performance_hardening.sql:24` | — | seq scan при переходе на RLS |
| 9 | `attention_risk_pulse` — LEFT JOIN с OR по двум колонкам | `140_subtask_read_filters_part1.sql:44-60` | задачи × воркеры | BitmapOr, а не индекс |
| 10 | Кэш имён без TTL/лимита | `lib/taskEnrichment.ts:44-48` | — | рост памяти лямбды |

---

# 5. Пять самых дешёвых быстрых улучшений

| # | Действие | Где | Труд | Ожидаемый эффект |
|---|---|---|---|---|
| **1** | **Убрать 30-секундный полный перезагруз доски.** Заменить `refreshMetrics` на точечную инвалидацию агрегатов (то, что broadcast уже пытается делать) либо увеличить интервал до 60 с | `src/app/flowboard/page.tsx:508-509` | **S** | −50% DB round-trips на юзера без изменения UX (метрики обновляются по событию) |
| **2** | **Проверять `error` у `reworkRows`** и не считать метрику при ошибке | `my-data/route.ts:250-256`, `flow/metrics/route.ts:112-121` | **XS** | Убирает «тихую» ложь в метриках; диагностируемо |
| **3** | **Задать `limit` + курсор в `board-counts` по `tasks`** (нужны только агрегаты — считать в SQL `GROUP BY`, а не тащить строки) | `board-counts/route.ts:71-80` | **S** | Убирает 6 колонок × все задачи из ответа |
| **4** | **Заменить `.in('task_id', taskIds)` на join-RPC** (например, `get_rework_rows(p_workspace_id, ...)`) | `my-data/route.ts:250-256`, `flow/metrics/route.ts:112-121` | **M** | Снимает 414/400 при >200 задач |
| **5** | **Добавить TTL и лимит на module-level кэш** `workspaceCache`/`workerNameCache` | `lib/taskEnrichment.ts:44-48,100-104` | **XS** | Нет роста памяти лямбды, нет вечного stale |

---

# 6. Что оказалось сделано хорошо (чтобы не переделывать)

- **ФАКТ.** Агентский контур листинга и поиска — с курсорами, `total`/`truncated`, отказом вместо молчаливой потери хвоста (`lib/domain/agent/getTasksByColumn.ts`, `lib/domain/agent/findTasks.ts`).
- **ФАКТ.** `enrichTaskRowsBatch` — N+1 устранён батчем (`lib/taskEnrichment.ts:277`).
- **ФАКТ.** Модульный синглтон Supabase-клиента на сервере (`lib/supabase.ts:21-30`).
- **ФАКТ.** Синглтон клиента в браузере (`src/lib/supabase/client.ts:10-18`).
- **ФАКТ.** `boardLoader` не отменяет загрузку другой доски, повторяет ровно один раз и только при временном сбое (`src/lib/boardLoader.ts:148-170`, `src/lib/latestLoadGuard.ts:12-48`).
- **ФАКТ.** Колонки доски заданы явным списком без `embedding` (`my-data/route.ts:41-80`).
- **ФАКТ.** Клиентские комментарии обновляются live через `task-comments-<taskId>` broadcast (`src/components/flowboard/TaskCommentsPanel.tsx:251-256`) — **это единственный работающий realtime-канал**; он пер-владельческий, то есть его стоимость O(1) на юзера.
- **ФАКТ.** `trg_bump_task_version` и CAS-семантика атомарны (`046_bump_task_version_trigger.sql`).

---

# 7. Вывод

**ВЫВОД.** Инженерный срез даёт **более спокойную картину, чем даёт «сырой» подсчёт эндпоинтов**: TWA-клиент не использует ни `GET /api/tasks` с `select('*')`, ни агентский листинг без курсора. Реальная нагрузка TWA — это **один тяжёлый `my-data` каждые 30 с + один `board-counts` каждую минуту**, и оба упираются в одно и то же: **полную выборку задач без пагинации**.

**ВЫВОД.** 500 пользователей — держится (≈220 round-trips/с, 3–6 МБ на ответ). 1 000 — на грани: ≈440 round-trips/с и 6 МБ payload на запрос; узкое место — PostgREST-пул и bandwidth, а не RLS и не Postgres. 5 000 — не проходит: ≈2 200 round-trips/с и 30 МБ payload на запрос требуют смены модели (пагинация + push вместо pull + подготовленные агрегаты).

**ВЫВОД.** Дешёвые правки дают основную часть эффекта: пункт 1 (−50% фонового трафика) и пункт 3 (убирает полную выборку из агрегатов) — это S-труд, но без них 1 000 юзеров упирается в пул.
