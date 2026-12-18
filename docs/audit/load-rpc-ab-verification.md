# A/B-проверка RPC-пути (шаг 2 техплана) — профиль kitamoru

Дата: 2026-12-18. Проект `onitask`, ref `atarmvtzvlwhkheeabeb`.
Профиль: telegram_id **425693173** (kitamoru) — 5 досок, 274 задачи.
Данные: боевая БД (Management API, read-only) + локальный запуск реального кода роутов.

## 1. Что сделано

1. **Флаг добавлен только в Preview-скоуп Vercel**: `vercel env add BUNDLE_RPC_ENABLED preview --value true --yes`
   (type Sensitive, Preview). Production не тронут.
2. **Редеплой превью** ветки `feat/auto-20261216-bbcbd6fe`:
   - новое: `https://onitask-ijbhs5jrr-vadim-ivanovs-projects.vercel.app` (dpl_7Lmfbavsje6uixyrNAA8nXXt7t6Y, Ready)
   - старое (без флага): `https://onitask-hdnfbe8mi-vadim-ivanovs-projects.vercel.app` (dpl_9YR49UA6UzLRGUNsXAQuerXcvDB8)
3. **Проверка флага в рантайме деплоя** (Vercel API, список env деплоя): **flag=true** у нового превью,
   **flag=false** у всех деплоев, включая 3 production-деплоя. **ФАКТ**
4. Смоук нового превью: `/` → **200**, 617 945 Б, 1,53 с.

## 2. Уровень данных: «старый путь vs RPC» — в боевой БД

Старый путь воспроизведён теми же запросами, что делает роут (workers/workspaces/tasks/task_enrichments/
workspace_settings/attention_risk_pulse/review_backlog/stuck_tasks/orphan_blockers/pending_escalations/
sprints/waiting_agent_tasks/task_column_history/profiles). Новый путь — реальные вызовы
`get_workspace_core`, `get_workspace_metrics`, `get_board_counts_bundle`, `get_attention_bundle`.
Сравнение — построчное, по всем полям, в одной сессии БД. **ФАКТ**

### 2.1 my-data → get_workspace_core

| Набор | Старый | RPC | Совпадение |
|---|---|---|---|
| Состав досок (scope) | 5 | 5 | ✅ множества равны (порядок массива различается) |
| Задачи | 274 | 274 | ✅ нет ниmissing, ни extra |
| Сырые поля задачи (33 колонки) | — | — | ✅ **0 расхождений** |
| Производные (story_points, waits_for_agent, parent_task_number, workspace_prefix, workspace_name, created_by_name, assigned_to_name) | — | — | ✅ **0 расхождений** |
| user_workers | 5 | 5 | ✅ |
| allWorkspaceWorkers | 16 | 16 | ✅ |
| workspaces | 5 | 5 | ✅ |
| sprints | 1 | 1 | ✅ и по порядку (created_at DESC) |
| task_enrichments | 81 | 81 | ✅ дублей task_id нет |
| profiles.status (люди) | 6 | 6 | ✅ |
| rework (review→in_progress) | 31 | 31 | ✅ |
| waiting_agent_task_ids | 0 | 0 | ✅ |
| workspace_settings (доска метрик) | — | — | ✅ объекты идентичны |

truncated = **false**, truncated_count = **0**. Размер jsonb-ответа RPC: **464 701 Б**.

### 2.2 Метрики → get_workspace_metrics

attention_risk 2=2 ✅; review_backlog / stuck / orphan / escalations / waiting_agent — 0=0 ✅.
metrics_workspace_id = `8ae98bcd-…` (первая доска membership) — совпадает с доской метрик старого пути.

### 2.3 board-counts → get_board_counts_bundle

tasks 274=274 ✅ · members 16=16 ✅ · sprints 1=1 ✅ · settings 5=5 ✅ · stuck 1=1 ✅ ·
workspace_ids ✅ · review_backlog/orphan/escalations 0=0 ✅.

### 2.4 attention/queue → get_attention_bundle

review 4=4 ✅ (подзадач в колонке review нет — фильтр `parent_task_id IS NULL` в RPC не вырезает ни одной
строки) · failed 9=9 ✅ · workers 16=16 ✅ · state 9=9 ✅ · tasks 6=6 ✅ · workspaces 5=5 ✅ ·
escalations/orphan/overload/waiting_agent 0=0 ✅.

## 3. Уровень HTTP: реальный код роутов

Локально подняты два `next dev` (порт 3121 — без флага, 3122 — с `BUNDLE_RPC_ENABLED=true`) с
настоящими ключами Supabase (service_role) и локально подписанным initData (свой HMAC-ключ бота,
подпись проверяется сервером так же, как Telegram). Запрос: `POST /api/workspaces/my-data`
`{init_data, partial: true, workspace_id: 8ae98bcd-…}` (доска с 2 задачами — ограничение сети, см. §4).

| | Старый путь | RPC-путь |
|---|---|---|
| HTTP | **200** | **200** |
| Время | 6 232 мс | **2 066 мс** (в логе `took=308ms` против 3 835 мс) |
| Размер | 12 025 Б | 12 334 Б |
| Лог роута | `[my-data] profile=… workspaces=5 tasks=2 sprints=0 metrics=ok` | `[my-data] bundle profile=… workspaces=1 tasks=2 sprints=0 metrics=ok` |

Deep-diff ответов: **17 расхождений, все — одно поле**:
1. `data.allWorkspaceWorkers[].user_status` — в OLD ключ **отсутствует**, в NEW присутствует (`null` / `"dnd"`).
   Причина в коде: старый путь возвращает `allWorkspaceWorkers` (сырые строки), а `workersWithStatus` использует
   только для метрик (`src/app/api/workspaces/my-data/route.ts:357,448`); новый путь возвращает
   `workersWithStatus` (`…/route.ts:491,577`). **Клиент это поле из allWorkspaceWorkers не читает**
   (`src/app/board/[slug]/page.tsx:105,197` — только фильтр участников; `flowboard/page.tsx:271` берёт
   `user_status` из `metrics.workers`) ⇒ регрессии нет, но форма ответа отличается.
2. `data.metrics.cached_at` — метка времени (ожидаемо).

Всё остальное (tasks, workspaces, workers, metrics, sprintsByWorkspace) — **побайтово равно**.

## 4. Ограничения (ДОП.)

1. **Полный (не partial) HTTP-A/B не выполнен.** С этой машины ответы Supabase REST > ~24 КБ обрываются
   на ~20–24 КБ: curl, Node/undici и .NET — одинаково; HTTP/1.0 и HTTP/1.1 — одинаково; `Range` игнорируется.
   Тот же запрос изнутри Supabase (pg_net) вернулся целиком: **200, 372 832 Б за 10 с** ⇒ проблема в сетевом
   пути до `*.supabase.co` с этой машины, **не в коде и не в БД**. Порог подтверждён: `limit=10` (12 КБ) — 0,7 с,
   `limit=20` (24 КБ) — зависание. Полный охват (274 задачи, 4 функции) поэтому проверен на уровне данных.
2. **HTTP-проверка на самом превью Vercel не выполнена**: `/api/workspaces/my-data` требует валидную подпись
   Telegram initData (HMAC бота), а `TELEGRAM_BOT_TOKEN` — sensitive-секрет Vercel, недоступный для чтения,
   ⇒ подпись не подделать. Даже с подписью ответ ~465 КБ с этой машины не скачался бы (п.1).
3. **attention/queue по HTTP не проверялся**: старый путь чистит `attention_item_state` (запись в прод) —
   тест ограничен только чтением, поэтому сверка — на уровне данных.
4. **board-counts по HTTP не проверялся**: RPC-ответ ~41 КБ > порога сети; сверка на уровне данных полная.
5. Alias-URL `onitask-git-feat-…-vercel.app` с этой машины не отвечает; канонический URL деплоя отвечает 200.

## 5. Выводы (ВЫВОД)

- **Данные RPC-пути идентичны старому пути** на всех четырёх функциях и на полном объёме профиля
  (274 задачи, 5 досок, 16 воркеров, 81 enrichment, 31 rework, 9 failed-run, 9 state): расхождений нет.
- **Форма HTTP-ответа** совпадает, кроме добавленного `user_status` в `allWorkspaceWorkers` (аддитивно,
  клиентом не используется) и `metrics.cached_at`.
- **Включать флаг в Production можно.** Перед включением решить одно: приводить ли форму ответа к полному
  паритету (вернуть сырых воркеров) или оставить `user_status` как есть.
- **Операционная поправка**: комментарий в `lib/server/rpcBundle.ts` («включение/выключение — без редеплоя»)
  для Vercel неточен — переменная фиксируется в деплое, поэтому и включение, и откат требуют нового деплоя
  (≈2 мин, `vercel redeploy`). Проверено: старые деплои после `env add` не меняются.
- Т3 (enrichment в PATCH) и Т4 (`pg_stat_statements.max`) остаются нерешёнными — на результат A/B не влияют.

## 6. Выкатка в Production (решение владельца: «включить в Production»)

1. **Флаг добавлен в Production-скоуп**: `vercel env add BUNDLE_RPC_ENABLED production --value true --yes`
   (Sensitive). Теперь переменная есть в обоих скоупах: Preview + Production.
2. **`vercel --prod` из воркtree не прошёл**: CLI отклонил настройку проекта
   («If defined, the Root Directory must be a relative path…»). Обойдено штатным путём проекта:
   fast-forward push `fe7d8d3..79f8d7b` в `main` ⇒ GitHub-интеграция собрала Production сама.
   (PR не создавался — выкатка по решению владельца; откат = revert/откат деплоя.)
3. **Новый production-деплой**: `dpl_B5ubmeqWHsT4znXjrHJk4EjNFmrf`
   (`https://onitask-i86306u6d-vadim-ivanovs-projects.vercel.app`), статус **Ready**, регион dub1.
   Лог сборки: `Cloning github.com/Kitamoru/Onitask (Branch: main, Commit: 79f8d7b)`.
4. **Флаг в рантайме прода**: env деплоя содержит `BUNDLE_RPC_ENABLED` (**flag=true**). **ФАКТ**
5. **Алиасы переключены на новый деплой**: `https://onitask.vercel.app`,
   `https://onitask-vadim-ivanovs-projects.vercel.app`, `https://onitask-git-main-…`.
6. **Смоук прода**: `/` → **200**; `POST /api/workspaces/my-data` без init_data → `{"error":"missing_init_data"}`
   (поведение до и после включения флага одинаково — аутентификация стоит раньше ветки RPC).
7. Локальный `main` в основном воркtree подтянут до 79f8d7b (fast-forward).

**Итог**: с первого авторизованного запроса доска в проде читается через RPC-бандлы
(`get_workspace_core` + `get_workspace_metrics`); при ошибке RPC — breaker/деградация, а не откат
на тяжёлый старый путь (класс B) и один откат (класс A).

**Откат** (если понадобится): `vercel rollback` на деплой `dpl_Mbzg51oC` (прод трёхдневной давности,
flag=false) **или** удалить `BUNDLE_RPC_ENABLED` из Production-скоупа + новый деплой из `main`.

