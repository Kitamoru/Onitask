# Технические решения по открытым пунктам плана нагрузки

**Дата:** 18.12.2026 (обновлено по ответам владельца) · **Ветка:** `feat/auto-20261216-bbcbd6fe` (HEAD 79f8d7b) · **Код не менялся, миграции не применялись.**
**Источники:** `docs/audit/load-open-issues.md`, `docs/audit/load-implementation-plan.md` (v9.1), `docs/audit/load-rpc-ab-verification.md`.
**Пометки:** **ФАКТ** — прочитано кодом; **ВЫВОД** — расчёт по коду; **ДОП.** — требует проверки в живом окружении.

## Решения владельца (18.12.2026) и что из них следует

| # | Ответ владельца | Следствие для технических решений |
|---|---|---|
| 1 | **Т3** (допустимо ли, что PATCH не возвращает enrichment) — делегировано senior backend | §3: даю рекомендацию по контракту lean-PATCH (что в ответе, чем догружать, как сохранить совместимость). За продуктовым владельцем — только подтверждения §3.2 |
| 2 | **Тариф Vercel — Hobby (12 одновременных)**, переход на Pro (≥40) отложен «до начала быстрого роста» | Сертификация сценария 1 000 юзеров на Hobby невозможна (пик `C_vera` = 7–39 > 12). В Т-3 критерий параллелизма переводится в **предусловие**, а сертифицируемая конфигурация ограничивается числом запросов/с, помещающихся в 12 (§2.4) |
| 3 | **Нагрузочный прогон разрешён** против боевой БД (отдельный стенд не обязателен) | Измерение Т4(б) можно делать на проде: только читающие POST-роуты, **исключить** `POST /api/attention/queue` (пишет DELETE по `attention_item_state`) и `POST /api/attention/queue/action`; никаких мутаций из нагрузки (§2.3) |
| 4 | **Перевыпуск Supabase PAT** отложен | На решения не влияет; PAT не является блокером — измеримость держится на счётчиках приложения, а не на чтении БД владельцем |

## 0. Сводка решений

| # | Решение | Где правится | Порядок | Риск |
|---|---|---|---|---|
| Г1 | Развести cron по минутам + клиентский джиттер таймеров | миграция 176; `flowboard/page.tsx:513`, `useBoardCounts.ts:37` | P1 | сдвиг окон GC/уведомлений |
| Г2 | Частичный индекс `tasks(workspace_id, column) WHERE needs_human` + LIMIT в CTE эскалаций | новая миграция; `174_workspace_read_bundle.sql:591` | P1 | блокировка записи ⇒ только CONCURRENTLY |
| Г3 | Один `DELETE … IN` на доску вместо цикла по отметкам | `lib/server/attentionActions.ts:121-148` | P1 | `.in()` >100 id ⇒ разбивать на чанки |
| Г4 | Таблица `telegram_updates` (UNIQUE update_id) + claim в начале webhook | `src/app/api/bot/webhook/route.ts:2095` | P2 | без миграции дедуп не работает (лог + счётчик) |
| Г5 | Realtime-подписка только при смонтированной доске | `src/contexts/DataContext.tsx:589-684` | P2 | окно устаревания ≤30 с (poll) |
| Г6 | В Т-2 разделить «degraded» и «флаг выключен»; fallback ограничен breaker'ом | правка плана §3.2 | P1 | нет |
| Г7 | В приёмке — `ILIKE '%DELETE FROM%'` вместо `ILIKE 'delete%'` | приёвочные SQL | P1 | вытеснение при `max=5000` |
| Г8 | `tasks.last_moved_by` + `moved_by` в триггере ⇒ 1 запись вместо 2 | `001_init.sql:651-663`; `tasks/[id]/route.ts:245` | P1 | лишняя колонка; для не-actor-событий NULL |
| Г9 | Проверить, что `db-max-rows` не действует на jsonb RPC; лимит `p_workspace_ids` ≤ 50 | `174_workspace_read_bundle.sql` | P1 | низкий |
| Т4(б) | Реестр счётчиков в процессе + минутный лог + `GET /api/debug/rpc-metrics` (защита `mcpAuth`); gauge параллелизма | `lib/server/rpcBundle.ts:163`; новый `lib/server/rpcMetrics.ts` | P1 | счётчики теряются на холодном старте ⇒ агрегат по логам |
| Т3 | PATCH возвращает lean-строку без enrichment; клиент мержит её со сторе и достраивает имена | `tasks/[id]/route.ts:339`; `lib/api/flow.ts:135`; `flowboard/page.tsx:595`; `TaskViewEdit.tsx:955` | P1, две фазы | старые клиенты в кэше Telegram ⇒ сначала `?lean=1` |

## 1. Г1–Г9

### Г1. Развести 9 cron-задач + джиттер
**ФАКТ.** Задания pg_cron в час/минуту 00: `001_init.sql:1651,1659,1670,1695` (`'0 * * * *'` / `'* * * * *'`), `:1624` (`'0 3'`), `:1629` (`'0 4'`), `:1685` (`'0 6'`); вне 00: `144:55`, `149:198`, `172:69`, `175:40`, `130:60/83`, `096:100`, `122:182`, `091:226`, `:092:83`, `041:10`, `038:18`, `036:13`, `077:155`, `081:108`. Клиентские таймеры без джиттера: `src/app/flowboard/page.tsx:513-518` (`setInterval(30_000)`), `src/hooks/useBoardCounts.ts:37` (`refetchInterval: 60_000`); джиттер есть только в ретраях (`useBoardCounts.ts:35-36`, `src/lib/boardLoader.ts:167-168`).
**Решение.** (1) Миграция 176: `cron.unschedule(jobname)` + `cron.schedule(jobname, '<минута> * * * *', …)` — часовые развести на `3/13/23/33/43/53` минут, остальные на `1/6/11/…/56`; сначала снять пики по `cron.job_run_details` (П13 плана). (2) Клиент: `setInterval(30_000 + Math.random()*10_000)`, `refetchInterval: 60_000 + jitter` (плавающая фаза от `Date.now()%период`) — чтобы 500 клиентов не били в одну секунду. **Риск:** сдвиг окон GC/уведомлений; джиттер меняет форму трафика, не объём. **Порядок:** P1.

### Г2. Порог/индекс глобального скана
**ФАКТ.** `public.pending_escalations` (`001_init.sql:1447-1458`) фильтрует только `needs_human = true AND "column" != 'done'` — `workspace_id` в условии нет ⇒ глобальная ветвь. Индекс `idx_tasks_needs_human` (`001_init.sql:250-252`) — `(needs_human, "column") WHERE needs_human AND "column" <> 'done'` ⇒ по доске не протаскивается. В RPC-бандле фильтр по доске есть (`174:595`, `174:326`), но применяется **после** скана по needs_human.
**Решение.** (1) Частичный индекс (новая миграция, только `CONCURRENTLY`, `lock_timeout=5s`):
```sql
CREATE INDEX CONCURRENTLY idx_tasks_needs_human_workspace
  ON public.tasks (workspace_id, "column")
  WHERE needs_human = true AND "column" <> 'done';
``` Даёт Index Cond по `workspace_id` для обеих форм (`= X` и `IN (…)`), которые шлют роуты ⇒ глобальный скан становится сканом по доске. (2) Страховка в функции: `LIMIT` в `escalation_rows` (`174:591-596`) + признак усечения (механизм `truncated/truncated_count` уже есть, `174:257-260`). (3) В Т-3 — критерий «глобальная ветвь ≤ 500 строк/вызов». **Риск:** CREATE INDEX блокирует запись ⇒ только CONCURRENTLY и после снятия пиков. **Порядок:** P1 (шаг 4 плана).

### Г3. Один DELETE … IN вместо цикла
**ФАКТ.** `src/lib/server/attentionActions.ts:121-148`: цикл до `MAX_STALE_DELETES_PER_PASS = 20` (:110, :126-146), по одному DELETE на отметку; вызовы — `src/app/api/attention/queue/route.ts:219` и `:399` (старый путь). В проде DELETE-ов по `attention_item_state` — 0 (Прил. А.3 плана).
**Решение.** Группировать по доске и делать **один** DELETE на доску:
```ts
const byWorkspace = new Map<string, string[]>();
for (const r of stale) {
  const list = byWorkspace.get(r.workspace_id) ?? [];
  list.push(r.item_ref); byWorkspace.set(r.workspace_id, list);
}
for (const [wsId, refs] of byWorkspace) {
  for (const chunk of chunkRefs(refs, 100)) {          // .in() с >100 id → длинный URL
    const { error } = await client.from('attention_item_state').delete()
      .eq('workspace_id', wsId).eq('item_kind', 'overload').in('item_ref', chunk);
    if (error) console.error('[attention] cleanup delete failed', { wsId, error });
  }
}
``` Интерфейс `AttentionStateDeleter` (`attentionActions.ts:91-101`) расширить методом `.in()`. **Риск:** низкий; метрика «сколько DELETE выполнено» перестаёт быть числом строк ⇒ поправить `tests/lib/attentionActions.test.ts`. **Порядок:** P1.

### Г4. Дедуп бота по update_id
**ФАКТ.** `update_id` в коде не используется (grep по `src/` — 0 совпадений). Webhook: `src/app/api/bot/webhook/route.ts:2095` (POST), тело — `:2110`. Дедуп задач — по `dedup_key` (`src/lib/bot/taskHandler.ts:69-79`, `:206-220`); у `/event` дедупа нет (`src/lib/bot/eventHandler.ts`).
**Решение.** Таблица + claim в начале POST:
```sql
CREATE TABLE IF NOT EXISTS public.telegram_updates (
  update_id   bigint PRIMARY KEY,
  chat_id     bigint,
  received_at timestamptz NOT NULL DEFAULT now()
);
```
```ts
const { error: dupErr } = await supabase.from('telegram_updates')
  .insert({ update_id: update.update_id, chat_id: update?.message?.chat?.id ?? null });
if (dupErr?.code === '23505') {                       // уже обработан
  console.log('bot_update_dedup{update_id=…}'); return new NextResponse('ok', { status: 200 });
}
if (dupErr) console.error('bot_update_dedup_store_failed', dupErr);   // не блокируем обработку
``` **Риск:** без миграции дедуп не работает ⇒ лог + счётчик `bot_update_dedup_skipped`. **Порядок:** P2 (трафик бота мал).

### Г5. WS-подписки только при открытой доске
**ФАКТ.** `src/contexts/DataContext.tsx:589-684`: эффект подписки на `postgres_changes`/`tasks` создаётся, как только задан `state.activeWorkspaceId` (`:590-591`), канал `global-tasks-${workspaceId}` (`:663-675`), teardown есть (`:677-683`); открыта ли доска — не проверяется.
**Решение.** Ввести в контекст признак «доска смонтирована» (`boardOpen`), который выставляет `src/app/flowboard/page.tsx` при mount и снимает при unmount; условие подписки — `activeWorkspaceId && boardOpen`. Teardown уже корректен ⇒ число WS-подписок = число открытых досок, а не число сессий. **Риск:** между закрытием доски и следующим poll (30 с, `flowboard/page.tsx:499-518`) изменения не приедут ⇒ деградация свежести с 0 до ≤30 с в фоне. **Порядок:** P2 (шаги 7–8).

### Г6. Fallback-путь 394 RT/с
**ФАКТ.** Старый путь `my-data`: 1 SELECT `profiles` (`lib/api-auth.ts:58-62`) + 1 `workers` (`my-data/route.ts:188`) + 12 параллельных запросов (`:213-311`) + 1 `task_column_history` (`:333-340`) + 1 `profiles` (`:351-353`) + 3 запроса `enrichTaskRowsBatch` (`lib/taskEnrichment.ts:292-296`) ⇒ **19 RT/вызов** (ВЫВОД по коду). `board-counts`: 9 запросов (`board-counts/route.ts:117-161`) + auth. `attention/queue`: 11 `.from(` + DELETE-цикл. Breaker урезает fallback: `lib/server/rpcBundle.ts:146-152` — после 3 неудач подряд 60 с degraded, тяжёлый старый путь не выполняется ⇒ **≤3 тяжёлых вызовов на функцию за 60 с**.
**ВЫВОД.** 394 RT/с как «fallback» недостижимы: при breaker'е это ≈ **0,2 RT/с**. Реалистичный «fallback» = полный откат флага `BUNDLE_RPC_ENABLED=false` ⇒ не degraded, а отдельный режим. **Решение.** В Т-2 (§3.2) добавить **две строки**: (а) *degraded* — ≤0,2 RT/с по breaker'у; (б) *режим без шага 2* — 19/10/12 RT на вызов ⇒ 16,7×19 + 5,0×10 + 6,7×12 ≈ **450 RT/с** (ВЫВОД), помеченный как «не сертифицируемая конфигурация». В Т-3 — критерий «доля запросов, ушедших в fallback/degraded, ≤1 % за 60 с» (измеряется счётчиком Т4(б)).

### Г7. Паттерн `ILIKE '%DELETE FROM%'`
**ФАКТ.** PostgREST-обёртка DELETE приходит в `pg_stat_statements` как `DELETE FROM …`; поиск по началу строки (`ILIKE 'delete%'`) обёртки с ведущими комментариями/переносами не ловит.
**Решение.** В приёвочных SQL:
```sql
SELECT sum(calls) AS deletes, round(sum(total_exec_time)/1000) AS sec
FROM pg_stat_statements
WHERE query ILIKE '%DELETE FROM%' AND query ILIKE '%attention_item_state%';
``` и исключать служебные запросы (`net.*`, `cron.*`, `ops_*`) — как в критерии Т-3 №4. **Риск:** при `pg_stat_statements.max = 5000` записи вытесняются ⇒ приёмочные числа ненадёжны ⇒ переход на счётчики приложения (Т4(б)). **Порядок:** P1.

### Г8. moved_by в триггере — одна запись вместо двух
**ФАКТ.** `001_init.sql:651-663` (`record_task_column_move()`) вставляет `(task_id, from_column, to_column, task_version)` — `moved_by` **не заполняется**. Комментарий `001_init.sql:298` обещает «Route Handler заполняет moved_by отдельным UPDATE», но grep `moved_by` по `src/` — **0 совпадений** ⇒ `moved_by = NULL` во всех строках, а выборки `WHERE moved_by IS NOT NULL` (`001_init.sql:1273`, `140_subtask_read_filters_part1.sql:64`) не видят ничего.
**Решение (одна миграция + правка роута).** (1) `ALTER TABLE public.tasks ADD COLUMN last_moved_by uuid REFERENCES public.workers(id) ON DELETE SET NULL;` (2) триггер:
```sql
INSERT INTO public.task_column_history
  (task_id, from_column, to_column, task_version, moved_by)
VALUES (NEW.id, OLD."column", NEW."column", NEW.version, NEW.last_moved_by);
``` (3) роут PATCH: при смене `column` добавить `last_moved_by = actor?.id ?? null` в тот же UPDATE — actor уже получен на `tasks/[id]/route.ts:160` (`getActiveWorkerInWorkspace`), рядом с `:102-104`. **Итог:** одна запись (нет отдельного UPDATE) + появляется актор в истории (чинит пустые выборки по `moved_by`). **Риск:** лишняя колонка в `tasks`; для перемещений не-actor'ом `moved_by` остаётся NULL — корректно. **Порядок:** P1 (связано с Т3).

### Г9. Неограниченный `.in()` в GET-URL
**ФАКТ.** Старый путь (отключён флагом): `my-data/route.ts:231,236,243,247,297,309` (`.in('workspace_id', …)`), `:337` (`.in('task_id', taskIds)`). RPC-путь отдаёт jsonb — `db-max-rows` ограничивает число строк, а функция возвращает одну ⇒ лимит не действует (ДОП.: подтвердить фактическим вызовом).
**Решение.** (1) ДОП.-проверка: `SELECT count(*) FROM public.get_workspace_core(<telegram_id>, NULL, NULL)` — убедиться, что PostgREST не урезает jsonb; (2) ограничить вход: `p_workspace_ids` ≤ 50, иначе 400; (3) `.in('task_id', …)` в старом пути закрыть `LIMIT`/чанками, если fallback остаётся поддерживаемым.

## 2. Т4 (вариант б): измерение без `pg_stat_statements`

**Что уже есть (ФАКТ).** `lib/server/rpcBundle.ts:61-80` — per-function breaker-state; `getBundleRpcFailureCount(fn)` (`:73`) и `resetBundleRpcState()` (`:78`) — счётчик **в памяти процесса**; логи `rpc_bundle_failures{fn,code}` (`:138`) и `rpc_bundle_degraded{fn}` (`:142`, `:148`, `:177`). Логи времени: `my-data/route.ts:441` (старый путь) и `:570` (bundle), `board-counts/route.ts:391`, `attention/queue/route.ts:341` и `:469`. Из диагностики есть только клиентский приёмник `src/app/api/debug/timings/route.ts:17` (POST, ≤4 КБ, только `console.info`); админ-роутов нет (`src/app/api/admin/**` отсутствует).
**Чего не хватает.** Счётчиков вызовов и латентности; окна/агрегации; **gauge параллелизма** (нужен для тарифного предусловия, §2.4); способа отдать p95/p99, долю degraded, RT/с и W_crit; сбора по всем эфемерным инстансам Vercel; DB-side времени по конкретным SQL (это умеет только `pg_stat_statements`).
**Проект счётчиков.**
1. Новый модуль `src/lib/server/rpcMetrics.ts` (реестр в памяти процесса, рядом с `rpcBundle.ts`):
```ts
export interface RpcFnMetrics {
  calls: number; ok: number; degraded: number; fallback: number;
  errorsByCode: Record<string, number>;
  latSum: number; latMax: number;
  buckets: number[];      // латентность: [10,25,50,100,250,500,1000,2500] мс
  perSecond: number[];   // кольцевой буфер 60 с → RT/с
  inFlight: number; inFlightMax: number;   // gauge параллелизма (для C_vera)
}
export function recordRpcCall(fn: string, st: 'ok'|'degraded'|'fallback', code: string, ms: number): void;
export function recordRouteCall(route: 'my-data'|'board-counts'|'attention-queue', ms: number): void;
export function snapshotRpcMetrics(): { fns: Record<string, RpcFnMetrics & {p50,p95,p99,rtPerSec,degradedShare}> };
```
2. **Где считать.** `lib/server/rpcBundle.ts:163-197` (`callBundleRpc`) — единственная горловина для всех четырёх функций: замер `t0/t1` вокруг `client.rpc` (`:183`), запись статуса/коды/латентности; ветки breaker'а (`:176-179`, `:140-152`) считать как `degraded`. На уровне роутов — `recordRouteCall` в `my-data/route.ts:119` и `:177`, `board-counts/route.ts:59`, `attention/queue/route.ts:59` (все уже имеют `startedAt` для логов «took=»). `inFlight` инкрементируется на входе в роут, декрементируется в `finally` ⇒ `inFlightMax` = пик параллелизма на инстанс.
3. **RT/с.** Число RT на вызов известно из кода: bundle-путь `my-data` = 2 RPC (`my-data/route.ts:132-150`), `board-counts` = 1 (`:68`), `attention/queue` = 1 (`:77`); старый путь = 19/10/12 (Г6) ⇒ **RT/с = Σ (route_calls[60 c]/60 × rt_per_call[route])**; записи (PATCH) считаются отдельно: 1 UPDATE + 1 upsert `task_enrichments` при story_points. **p95/p99** — по корзинам латентности RPC (client-side: сеть + ожидание PostgREST + исполнение); **доля degraded** = (degraded+fallback)/calls за 60 с ⇒ критерий Т-3 №15; **W_crit** — прокси `wait_ms = client_latency − exec_ms` (`exec_ms` добавляется в функции 174 как `clock_timestamp() − statement_timestamp()`), точное `db-pool` снимает владелец из конфигурации проекта (**ДОП.**).
4. **Как отдавать наружу.** (а) Раз в минуту на инстанс — `rpc_bundle_metrics{fn=core,calls=…,ok=…,degraded=…,fallback=…,p95=…,p99=…,rt_per_s=…,in_flight=…}` ⇒ агрегат по всем инстансам = запрос по логам Vercel (единственный источник, переживающий пересоздание инстансов). (б) Диагностический эндпоинт **`GET /api/debug/rpc-metrics`** (в папку `debug`, рядом с `/api/debug/timings`) — snapshot одного инстанса; защита — существующим `mcpAuth` (Bearer `mcp_agent_key`, `lib/shared/mcpAuth.ts`), новых секретов не требуется. (в) **Не** писать метрики в БД — это добавило бы путь записи (запрещено §10 плана).
5. **Границы.** Счётчики не заменяют DB-side время по конкретным SQL ⇒ Т-3 №1/№2/№14 закрываются комбинацией «app-счётчики + `exec_ms` в 174»; при `pg_stat_statements.max=5000` app-счётчики — основной измеритель, а `pg_stat_statements` остаётся только для top-N планов (не измеряется ⇒ ДОП.).

### 2.3. Нагрузочный прогон на боевой БД (владелец разрешил, только чтение)
**ФАКТ.** Все три читающих роута — POST (`my-data/route.ts:107`, `board-counts/route.ts:37`, `attention/queue/route.ts:44`), потому что initData идёт в теле. `attention/queue` при чтении пишет: `cleanupStaleOverloadState` → DELETE по `attention_item_state` (`attention/queue/route.ts:219` и `:399` ⇒ `attentionActions.ts:121-148`).
**Решение.** Прогон против боевой БД разрешён, но: (1) **только** `POST /api/workspaces/my-data` и `POST /api/workspaces/board-counts`; (2) **исключить** `POST /api/attention/queue` (пишет DELETE) и `POST /api/attention/queue/action`; (3) никаких PATCH/POST-мутаций задач из нагрузки (PATCH пишет `tasks` + `task_enrichments` + `task_column_history`); (4) ступенчатый профиль (10 % → 25 % → 50 % расчётного пика) со стоп-условиями по `rpc_bundle_degraded` и `p95`; (5) измеряемые числа — счётчики приложения (п. 1–4), агрегат по логам Vercel; (6) оговорка: прод-профиль содержит 274 задачи / 5 досок ⇒ измеренное **время ответа** переносится на 200 досок только как оценка, **число RT/с** переносится точно (оно не зависит от объёма данных).

### 2.4. Тариф Vercel Hobby (12 одновременных) — предусловие, а не измеряемый критерий
**ФАКТ.** `C_vera = R × T` (план §3.3): пик 70–87 вызовов/с при T = 0,1–0,45 с ⇒ `C_vera` = 7–39; на Hobby (12) пик **не помещается**.
**ВЫВОД.** Сертификация сценария 1 000 юзеров / 200 досок на текущем тарифе невозможна. Варианты фиксации: **(а) «Pro (≥40) — явное предусловие приёмки»** (рекомендую: дешёво, проверяемо, не требует менять модель) или **(б) ограничить сертифицируемую конфигурацию параллелизмом под Hobby**: `R × T ≤ 12` ⇒ при T ≤ 0,45 с ⇒ **R ≤ 26,7 вызовов/с**. Это ≈ 200 клиентов с троттлом шага 6: my-data 1/30 с = 6,7 + board-counts 5 + attention 6,7 ≈ **18,4 вызовов/с** ⇒ `C_vera` ≈ 8,3 ⇒ помещается в 12 (ВЫВОД).
**Решение.** В Т-3: критерий №6 («параллелизм Vercel») переводится из измеряемого в **предусловие «тариф ≥ N»**; измеряемой остаётся величина `in_flight_max` (gauge, п. 1–2) с порогом «пик параллелизма ≤ лимита тарифа». Одновременно зафиксировать: до перехода на Pro сертифицируется только конфигурация варианта (б) ⇒ сценарий 1 000 юзеров помечается «не сертифицирован на текущем тарифе» (ДОП.: число инстансов Vercel для пересчёта `C_vera` = Σ по инстансам — брать из заголовков деплоя).

## 3. Т3 (техническая часть): PATCH без enrichment в ответе

**Решение владельца: делегировано senior backend** (18.12.2026) — ниже рекомендация; за продуктовым владельцем остаются три подтверждения (§3.2).
**ФАКТ — текущий путь (`src/app/api/tasks/[id]/route.ts`).** `authenticateRequest` (`:57`, SELECT `profiles`) → SELECT `tasks` (`:109-113`) → `isWorkspaceMember` (`:123`) → `getTaskWritePermission` (`:145`) → `loadSubtaskParent` (`:150`, `:376`) → `getActiveWorkerInWorkspace` (`:160`) → UPDATE (`:303-309`) → upsert `task_enrichments` (`:320-333`) → `enrichTaskRow` (`:339`) → broadcast (`:346`). `enrichTaskRow` (`lib/taskEnrichment.ts:210-273`) тянет `getWorkspaceInfo` (`:46`) + `getParentTaskNumbers` (`:24`) + `getWorkerName`×2 (`:106`) ⇒ **0–3 лишних RT** (в процессе кэш `:41-42`). Ответ: `{ task: responseTask, warning }` (`:357-360`); клиент ждёт `TaskEntity` (`src/types/flowboard.ts:459-465`) и мапит через `mapTaskRow` (`src/lib/api/flow.ts:37-97`), которому нужны `full_id/workspace_prefix/task_number`.

### 3.1. Рекомендация: контракт lean-PATCH
**Что остаётся в ответе:** `{ task: <lean row>, version, moved_to_column_at, enrichment_omitted: true, warning? }` — **ключ `task` сохраняется**, меняется только состав полей. Lean row = колонки `tasks` **без** `embedding/embedding_hash/embedding_updated_at` (сейчас их отбрасывает `enrichTaskRow` — при возврате сырья они уедут в ответ) и **без** `full_id/workspace_prefix/workspace_name/assigned_to_name/created_by_name/story_points/parent_task_number`. Обязательный состав: `id, workspace_id, column, title, description, tags, priority, deadline, assigned_to, reviewer_id, sprint_id, cognitive_weight, version, position, metadata, created_at, updated_at, moved_to_column_at, created_by, parent_task_id, subtask_index, task_number, is_blocked, needs_human`.
**Чем клиент догружает:** (1) **основной путь — уже существующая доска**: `POST /api/workspaces/my-data` с `partial=true` (bundle `get_workspace_core` уже содержит workers, workspaces, enrichments, имена — `174`); после мутации клиент дёргает `loadBoardsData({partial:true})` (`flowboard/page.tsx:501`) ⇒ 2 RPC, без новых эндпоинтов; (2) **холодный путь** (задача открыта не из стора — deep-link/уведомление): добавить `GET /api/tasks/[id]` (обогащённый, 1 вызов). В `src/app/api/tasks/[id]/route.ts` экспортируются **только** PATCH и DELETE (GET нет) ⇒ эндпоинт новый, но только на чтение и только на холодном пути.
**Обратная совместимость (двухфазно, рекомендую):** фаза 1 — параметр `?lean=1` (или тело `lean: true`) ⇒ lean-ответ, по умолчанию старый обогащённый + лог `tasks_patch_lean{v=1|0}` (оценка хвоста старых клиентов в кэше Telegram WebApp); фаза 2 — после релиза клиента флаг `TASKS_PATCH_LEAN=1` (Vercel env, откат без релиза, как `BUNDLE_RPC_ENABLED`). Старый контракт не удаляется, пока в логах есть `v=0`.
**Что меняется в клиенте:** `src/lib/api/flow.ts:135-160` (`patchTask`) возвращает `{ patch, version, warning }` вместо `TaskEntity`; новый хелпер `applyTaskPatch(existing, patch, ctx:{prefix, workers})` мержит изменения в сущность из стора, пересобирает `full_id` через существующий `resolveFullId` (`flow.ts:44`), подставляет `assigned_to_name/created_by_name` из workers стора и `story_points` — из отправленного клиентом значения. Точки вызова: `src/app/flowboard/page.tsx:595-598` (сейчас `dispatch({type:'PATCH_TASK', payload: result.task})`), `src/components/flowboard/TaskViewEdit.tsx:955-958` (`onSave`), `TaskViewEdit.tsx:745-751` (claim — нужен только `version/warning`), `src/components/flowboard/useSubtaskMutations.ts:63-71` (ответ не использует — правок нет).
**Риски для клиентов, полагающихся на enrichment в ответе:** (а) пропадают `full_id/assigned_to_name/created_by_name` ⇒ любой потребитель вне `mapTaskRow` увидит `undefined` — в этом репо читателей ответа PATCH ровно три (`flow.ts:153` и три вызова выше), **ДОП.-проверка**: `/api/agent/*` (update_task, move_task) и MCP-роуты — используют ли они PATCH-ответ (по коду пишут в Supabase напрямую ⇒ риск ограничен этим репо, но проверить); (б) `story_points` больше не приходит от сервера ⇒ клиент применяет отправленное значение сам ⇒ при отказе записи (500) значение разойдётся ⇒ на 500 клиент обязан откатить оптимистичное значение; (в) окно устаревания имён ≤30 с (poll) ⇒ карточка может показать старое имя исполнителя, пока не придёт partial-обновление; (г) отказоустойчивость: без broadcast/Realtime при закрытой доске (Г5) имя обновится только с poll.
**Эффект (ВЫВОД):** PATCH = 6–9 RT/вызов ⇒ lean-путь 6–7 ⇒ **−0…−3 RT на мутацию**, при 33,3 мутации/с (Т-2) это **−33…−100 RT/с**; вместе с Г8 (1 запись вместо 2) снимается и вторая запись на перемещение.

### 3.2. Что остаётся за продуктовым владельцем подтвердить
1. Допустимо ли, что карточка задачи до следующего partial-обновления (≤30 с) может показывать прежнее имя исполнителя/создателя.
2. Допустимо ли «оптимистичное» применение `story_points` на клиенте (без подтверждения сервером в ответе).
3. Согласие на включение lean **по умолчанию** (фаза 2, `TASKS_PATCH_LEAN=1`) после переходного периода, в течение которого в логах есть `tasks_patch_lean{v=0}`.

## 4. Что остаётся за владельцем

1. **Продукт:** три подтверждения по Т3 (§3.2) — остальное делегировано senior backend.
2. **Тариф Vercel:** сейчас Hobby (12) ⇒ сценарий 1 000 юзеров не сертифицируется; выбрать фиксацию — «Pro ≥ 40 — предусловие» или сертификация конфигурации `R ≤ 26,7 вызовов/с` (§2.4).
3. **`db-pool` PostgREST и лимиты Realtime** — точное `W_crit` и лимит WS-подписок ⇒ критерий Т-3 №5 остаётся ДОП.
4. **Лимит ответа серверной функции (~4,5 МБ)** — платформа; влияет на Т2 (предел 4 МБ в RPC задан в `174:22-33`).
5. **Порядок миграций 176+**: Г2 (CONCURRENTLY-индекс), Г8 (`last_moved_by`), Г4 (`telegram_updates`) — применить после снятия пиков по `cron.job_run_details`.
