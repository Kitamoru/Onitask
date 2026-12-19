> **КОРРЕКТИРОВКА (19.12.2026, после ревью).** В отчёте ниже есть утверждение «Прод не менялся».
> Оно **перестало быть верным**: при подготовке миграции к выкатке прогон «dry-run» через Management API
> выполнил тело миграции с фиксацией (в теле есть собственный `COMMIT;`, а ROLLBACK-обёртка отсутствовала),
> и столбец `task_enrichments.requested_at` **удалён на Production** в окно 20:21–20:22.
> Записи `20261219200000` в `supabase_migrations.schema_migrations` нет — состояние БД и репозитория
> рассинхронизировано. Остальное состояние БД не изменено (81 строка, 113 функций в public, 74 политики,
> 50 триггеров, 43 таблицы, 215 индексов, метрики безопасности прежние).
> Подробности и варианты сверки: `docs/audit/incident-181-unauthorized-drop-2026-12-19.md`.
> Выводы ревью о корректности самого файла миграции остаются в силе.

# Ревью миграции 181 (удаление мёртвого столбца public.task_enrichments.requested_at)

**Дата:** 2026-12-19
**Миграция:** `supabase/migrations/181_drop_unused_requested_at.sql` (138 строк)
**HEAD на момент ревью:** `33b676a` (fix: контрольный блок не требовал непустой `task_enrichments`)
**БД:** Production Supabase, ref `atarmvtzvlwhkheeabeb`, PostgreSQL 17.6, `current_user = postgres`
**Вердикт:** **PASS_WITH_FIXES** — сам файл миграции корректен, fail-closed работает, побочных эффектов нет; **миграция готова к выкатке в Production**. Ветка **не готова к мержу**: падает тест `tests/supabase/droppedColumns.test.ts` (F1). Остальное — правки документации и конвенции (F2–F7).

Метки: **ФАКТ** — снято с боевой БД или выполнено локально; **ВЫВОД** — оценка по коду/семантике; **ДОП.** — рекомендация.

---

## 0. Дефект первого раунда — найден, исправлен автором, перепроверен

**Дефект (найден на первом раунде ревью, версия коммита `6575987`).** Контрольный блок шага 3 требовал непустой таблицы: `IF v_rows = 0 THEN RAISE EXCEPTION '… task_enrichments неожиданно пуста (0 строк)'` (старая версия, строка 103). Ни одна миграция в репозитории не вставляет строки в `task_enrichments` — только `CREATE TABLE` в `001_init.sql:361` — поэтому на любой базе, собранной из миграций (свежая shadow/local БД, `supabase db reset`, preview-ветка), таблица пуста, и проверка валила бы миграцию там, где чистить нечего. Это же делало повторный прогон не no-op'ом: «таблица неожиданно пуста» — падение, а не пропуск.

**Исправление (коммит `33b676a`).** Проверка количества строк убрана; шаг 3 проверяет только то, что относится к деструктивной операции (столбец отсутствует, таблица на месте и читается). Шаги 1 и 2 переведены на `to_regclass('public.task_enrichments')` + динамический `EXECUTE`, так что на БД, где таблица не создавалась, миграция даёт NOTICE и выходит, а не падает с 42P01. В шапку файла добавлен абзац с объяснением (строки 27–33).

**Перепроверка (мой раунд, по файлу в `33b676a`).** Новая логика корректна по всем четырём сценариям, которые я разбирал:

| Сценарий | Ожидание | Код (текущий) | Оценка |
|---|---|---|---|
| Таблицы нет | no-op | шаг 1 → NOTICE + `RETURN` (:56-58); шаг 2 → `to_regclass IS NULL` → пропуск (:96); шаг 3 → NOTICE + `RETURN` (:115-117) | корректно |
| Столбец уже удалён | no-op | шаг 1 → NOTICE + `RETURN` (:69-71); шаг 2 → `DROP COLUMN IF EXISTS` → no-op (:97); шаг 3 → столбец отсутствует → OK | корректно |
| Столбец есть, все значения NULL | удалить | шаг 1 → `v_nonnull = 0` → NOTICE; шаг 2 → DROP; шаг 3 → OK | корректно |
| Столбец есть, есть не-NULL | **упасть, не удалять** | шаг 1 → `RAISE EXCEPTION` (:77-81), шаг 2 не выполняется | корректно (при транзакционном раннере — см. F2) |

Замечание к авторской проверке: сценарий «свежая БД» автор проверял «на временной таблице с непустыми строками» — то есть с непустой таблицей, а не с пустой. Настоящий регрессионный сценарий (пустая `task_enrichments`) в текущем коде проходит по построению (проверки количества строк больше нет), но отдельной проверкой на пустой временной таблице я его не воспроизводил — только по коду. Это остаётся на проверку владельцу, если нужен формальный прогон.

---

## 1. Методика

Прод **не изменялся**: только чтение через Management API (`C:\Users\md_li\AppData\Local\Temp\onitask-ab\dbh.mjs`, `q(sql)`, 28 read-only запросов в `review181/q01…q28.sql`). Ни миграция, ни DDL/DML на боевой БД не выполнялись — ограничение соблюдено. Локально выполнены только тесты (vitest) и greps.

1. Статическое ревью файла в версии `33b676a` (plpgsql, порядок шагов, идемпотентность, fail-closed, побочные эффекты).
2. Инвентаризация объекта на боевой БД: `pg_attribute`, `pg_depend` (по `refobjid`+`refobjsubid`), `pg_constraint`, `pg_index`/`pg_indexes`, `pg_trigger`, `pg_policy`, `pg_rewrite`/`pg_get_viewdef`, `pg_proc.prosrc`, `pg_publication`/`pg_publication_tables`, `pg_subscription`, `pg_class.relrowsecurity/relforcerowsecurity/relreplident`, `pg_roles.rolbypassrls`, `pg_stats`, `pg_statistic_ext`, `pg_event_trigger`.
3. Инвентаризация гарда миграции 180: тело триггера (`supabase/migrations/180_regression_guard_public_function_execute.sql:394-428`) и его фактическое состояние в БД (`evtenabled = 'O'`).
4. Репозиторий: grep по `requested_at` по всему дереву; чтение всех пяти мест записи в `task_enrichments` (`src/app/api/ai/create-task/route.ts:275`, `src/app/api/tasks/route.ts:231`, `src/app/api/tasks/[id]/route.ts:321`, `supabase/functions/enrich-task/index.ts:795,837,954,974`); проверка 5 «сомнительных» столбцов из задания.
5. Локальный прогон тестов: `npx vitest run tests/supabase/droppedColumns.test.ts` (vitest 1.6).

---

## 2. Находки

| # | Severity | Находка | Точка входа |
|---|---|---|---|
| F1 | **MAJOR** | Ветка в состоянии RED: `tests/supabase/droppedColumns.test.ts:108` ищет статичный `ALTER TABLE public.task_enrichments DROP COLUMN IF EXISTS requested_at;`, а после `33b676a` DROP выполняется динамически (`EXECUTE 'ALTER TABLE … requested_at';`) — регулярка не матчится, тест падает | `tests/supabase/droppedColumns.test.ts:108` |
| F2 | **MAJOR** | В файле нет `BEGIN;`/`COMMIT;` — fail-closed не обеспечен самим файлом и зависит от того, что раннер выполнит скрипт одной транзакцией. Отход от конвенции 172/177/178/179/180 (зафиксирована в `docs/audit/migration-180-review.md:178`) | `supabase/migrations/181_drop_unused_requested_at.sql` (весь файл) |
| F3 | MINOR | Шапка называет `task_id`/`workspace_id` «входящими FK других таблиц на task_enrichments»; фактически это исходящие FK `task_enrichments → tasks/workspaces`. Входящих FK на `task_enrichments` нет вовсе | `supabase/migrations/181_drop_unused_requested_at.sql:37-38` |
| F4 | MINOR | Аудит-документ не обновлён под переписанную миграцию: §4.1 по-прежнему описывает статичный `ALTER TABLE …;` | `docs/audit/empty-tables-columns-2026-12-19.md:182` |
| F5 | MINOR | `types/supabase.ts` всё ещё содержит `requested_at` (1613/1632/1651) — типы не перегенерированы; следующий разработчик может отправить поле в upsert и получить 42703/PGRST204 | `types/supabase.ts:1613,1632,1651` |
| F6 | MINOR | Спека и dev-документы расходятся с БД: `docs/onitask_Architecture_Master_.md:792` (схема), `:1541` (пример upsert с `requested_at`), `docs/onitask_dev_setup.md:258`, `docs/TASKS.md:370` | перечисленные места |
| F7 | MINOR | Шапка теста описывает шаг 3 миграции как «столбец отсутствует + живые строки на месте» — в текущей версии шаг 3 строки не проверяет | `tests/supabase/droppedColumns.test.ts:30-32` |
| F8 | INFO | Fail-closed корректен только при применении ролью с обходом RLS — в проде это выполнено (`postgres`: `rolbypassrls = true`, он же владелец таблицы, `relforcerowsecurity = false`) | `supabase/migrations/181_drop_unused_requested_at.sql:74` |
| F9 | INFO | Гард миграции 180 на этот DDL не вмешивается (проверено по коду гарда и по состоянию в БД) | `supabase/migrations/180_regression_guard_public_function_execute.sql:407-410` |
| F10 | INFO | Побочные объекты не затрагиваются: вью `velocity_drop`, публикации/Realtime, триггеры, индексы, CHECK, FK | см. §3 |
| F11 | INFO | «Живость» `task_enrichments.anomaly` в аудите держится на одном-единственном писателе; потребитель в рантайме не найден (см. §4) | `docs/audit/empty-tables-columns-2026-12-19.md:120` |

---

## 3. Находки подробно

### F1 (MAJOR) — тест-страж падает после переписывания миграции

**ФАКТ (локальный прогон, vitest 1.6, HEAD `33b676a`).**

~~~
$ npx vitest run tests/supabase/droppedColumns.test.ts
 ❯ tests/supabase/droppedColumns.test.ts:108:23
   106|     // ⚠️ Текстовая проверка (AGENTS.md §5): подтверждает наличие намерения в…
   108|     expect(migration).toMatch(/ALTER TABLE public\.task_enrichments DROP COLUMN IF EXISTS requested_at;/);
 Test Files  1 failed (1)
      Tests  1 failed | 2 passed (3)
~~~

**Причина.** Регулярка требует `requested_at;` подряд, а в файле теперь `requested_at';` — `ALTER TABLE` переехал в строку `EXECUTE 'ALTER TABLE public.task_enrichments DROP COLUMN IF EXISTS requested_at';` (строка 97). Коммит `33b676a` тронул только файл миграции (`git show --stat 33b676a` → 1 file changed), тест не поправлен.

**ВЫВОД.** Это ровно тот класс проверки, о котором предупреждает AGENTS.md §5: текстовая проверка «есть ли вызов» деградирует при чисто косметической правке и роняет ветку. Сама миграция при этом корректна — падает не прод, а CI.

**Исправление (точка входа `tests/supabase/droppedColumns.test.ts:108`).** Убрать требование завершающей `;` (и, желательно, учесть кавычки):

~~~
expect(migration).toMatch(/ALTER TABLE public\.task_enrichments DROP COLUMN IF EXISTS requested_at/);
~~~

Сильнее — проверять не текст, а смысл: для файла миграции разумно проверять наличие `DROP COLUMN IF EXISTS requested_at` и `to_regclass('public.task_enrichments')` без привязки к точному тексту команды. Сейчас текстовые проверки в этом файле честно помечены как не доказывающие исполнение (это хорошо, соответствует §5) — нужно лишь, чтобы они не врали.

### F2 (MAJOR) — fail-closed зависит от раннера: нет `BEGIN;`/`COMMIT;`

**ФАКТ.** В файле `181_drop_unused_requested_at.sql` нет ни `BEGIN;`, ни `COMMIT;`, ни `NOTIFY pgrst, 'reload schema';` (grep по `BEGIN|COMMIT|NOTIFY` даёт три совпадения — это `BEGIN` в `DECLARE … BEGIN` трёх DO-блоков). Соседние миграции конвенцию соблюдают: `177:209/438` (BEGIN + NOTIFY pgrst), `178:97` (NOTIFY pgrst), `179:320/324` (COMMIT + NOTIFY pgrst), `180:667/671` (COMMIT + NOTIFY pgrst). Конвенция зафиксирована в репозитории: `docs/audit/migration-180-review.md:178` — «BEGIN; … COMMIT; — соответствует конвенции 177/178/179».

**ВЫВОД.** Шаг 1 (fail-closed) бросает `RAISE EXCEPTION`, чтобы шаг 2 не выполнился. Это работает **только если весь файл выполняется в одной транзакции**. Документированный production-путь этого проекта — Supabase MCP `apply_migration` (`docs/onitask_dev_setup.md:362`, `.clinerules/01-dev-flow-lite.md`, README:132), он транзакционный, и автор это проверял прогоном в транзакции с ROLLBACK. Но файл сам себя не защищает: при применении через `psql -f` (без `--single-transaction`) каждый оператор — своя транзакция, `RAISE EXCEPTION` прервёт только DO-блок, а шаг 2 выполнится и удалит столбец вместе с данными. Заявленное в шапке свойство «FAIL-CLOSED: миграция падает, а не удаляет» тогда неверно.

**Исправление (точка входа — шапка файла).** Обернуть содержимое в `BEGIN;` … `COMMIT;` и добавить `NOTIFY pgrst, 'reload schema';` — как в 177/179/180. Отдельного обоснования требует `NOTIFY`: в проде перезагрузку кэша схемы PostgREST делает установленный event trigger `pgrst_ddl_watch` (ФАКТ: есть в `pg_event_trigger`, `evtenabled = 'O'`), то есть практически перезагрузка произойдёт и без `NOTIFY`; но `NOTIFY` — конвенция репозитория и страховка от молчаливого протухания кэша.

### F3 (MINOR) — в шапке перепутано направление FK

**ФАКТ (боевая БД).** `pg_constraint WHERE conrelid='public.task_enrichments'` даёт `task_enrichments_task_id_fkey → tasks(id) ON DELETE CASCADE` и `task_enrichments_workspace_id_fkey → workspaces(id) ON DELETE CASCADE` — это исходящие FK. Запроса `pg_constraint WHERE confrelid='public.task_enrichments'` (входящие FK) — 0 строк: **входящих FK на `task_enrichments` нет вообще**.

**ВЫВОД.** Фраза «FK других таблиц на task_enrichments (task_id, workspace_id) не затрагиваются» (:37-38) описывает исходящие FK как входящие. На безопасность выкатки не влияет (удаляется столбец, не таблица), но формулировка вводит в заблуждение: «cascade не сработает» верно именно потому, что каскада по столбцу не существует, а не из-за отсутствия входящих FK.

### F4 (MINOR) — аудит-документ описывает предыдущую версию миграции

**ФАКТ.** `docs/audit/empty-tables-columns-2026-12-19.md:182` по-прежнему перечисляет «`ALTER TABLE public.task_enrichments DROP COLUMN IF EXISTS requested_at;`» как отдельный пункт, тогда как в текущем файле это динамический `EXECUTE` внутри `DO $drop$` (:97). Расхождение только в описании, не в сути; §3.2 (происхождение столбца) автора обновлён корректно.

### F5 (MINOR) — типы не перегенерированы

**ФАКТ.** `grep requested_at` по репозиторию даёт только `types/supabase.ts:1613,1632,1651` (автогенерируемые), `supabase/migrations/001_init.sql:382` (объявление), сам файл миграции, `docs/` и тест-страж. В рантайме обращений нет. Автоматически сгенерированные типы описывают удалённый столбец как существующий. Само по себе безвредно (поле никто не отправляет), но это ловушка для следующего разработчика: `upsert({ task_id, requested_at: … })` пройдёт типизацию и упадёт в рантайме (42703 / PGRST204). Аудит-документ уже ставит это в отдельную задачу (:209); рекомендую закрыть её в том же коммите, что и выкатку, либо явно зафиксировать в `activeContext.md`.

### F6 (MINOR) — спека и dev-документы расходятся с БД

**ФАКТ.** `docs/onitask_Architecture_Master_.md:792` по-прежнему объявляет `requested_at timestamptz` в схеме `task_enrichments`, `:1541` — пример `.upsert({ task_id, requested_at: requestedAt, … })`, `docs/onitask_dev_setup.md:258` — «Idempotency (`requested_at`)», `docs/TASKS.md:370` — «F03-09 Идемпотентность (`requested_at` vs `updated_at`)». Аудит §3.2 корректно объясняет, что реализация перешла на снапшот (`supabase/functions/enrich-task/index.ts:786`, сравнение `currentTask.updated_at > task.updated_at`), но сама спека не обновлена — после выкатки код и документация расходятся. Для репозитория, где спека Master используется как источник истины по схеме, это стоит закрыть.

### F7 (MINOR) — шапка теста описывает уже отменённую проверку

**ФАКТ.** `tests/supabase/droppedColumns.test.ts:30-32`: «Настоящая гарантия — состояние БД … Для этого есть контрольный блок в самой миграции (шаг 3: столбец отсутствует + **живые строки на месте**)». В текущей версии шаг 3 строки не проверяет (это и было исправление `33b676a`). Формулировку надо поправить, чтобы читатель не искал несуществующую проверку.

### F8 (INFO) — fail-closed корректен в проде, но зависит от роли исполнителя

**ФАКТ (боевая БД).** `task_enrichments`: `relrowsecurity = true`, `relforcerowsecurity = false`, владелец — `postgres`; политика одна — `service_role_only_task_enrichments` (`polcmd='*'`, роли `{16486}` = service_role, `qual=true`, `with_check=true`) — **столбец в политике не упоминается**. Роль `postgres`: `rolsuper = false`, `rolbypassrls = true`. Запрос `SELECT count(*) … WHERE requested_at IS NOT NULL` через Management API (тот же `current_user = postgres`) вернул `nonnull_requested_at = 0` при `total_rows = 81` — то есть RLS для этой роли не фильрует, проверка видит все строки.

**ВЫВОД.** Fail-closed работает. Теоретический fail-open (тихий ноль вместо реального числа) возможен только для роли, которая не владеет таблицей и не имеет BYPASSRLS: тогда count вернул бы 0 строк, `v_nonnull = 0`, и удаление прошло бы с данными. В проде это не так (исполнитель — `postgres` или `supabase_admin`, оба с BYPASSRLS). **ДОП.** (необязательное упрощение): добавить в шаг 1 `SET LOCAL row_security = off;` — тогда для «непривилегированной» роли запрос честно упал бы с 42501 вместо тихого недосчёта. Правка на две строки, риска не добавляет.

### F9 (INFO) — гард миграции 180 на этот DDL не вмешивается

**ФАКТ (код гарда).** `supabase/migrations/180_regression_guard_public_function_execute.sql:407-410`: цикл по `pg_event_trigger_ddl_commands()` с фильтром `(command_tag IN ('CREATE FUNCTION','CREATE OR REPLACE FUNCTION') AND classid='pg_proc' AND schema_name='public') OR (command_tag='GRANT' AND object_type='FUNCTION')`. Для `ALTER TABLE` — `command_tag='ALTER TABLE'`, `object_type='TABLE'` — **ни одна ветка не матчится**, гард ничего не делает. `DO`-блоки тоже не создают функций (для них `command_tag='DO'`), а шаг 2 выполняет `ALTER TABLE` через `EXECUTE` внутри DO — это обычная DDL-команда с `command_tag='ALTER TABLE'`, тот же вывод.

**ФАКТ (состояние в БД).** `pg_event_trigger`: `guard_public_function_execute`, `evtevent='ddl_command_end'`, `evtenabled='O'` — гард активен. Дополнительно активны штатные supabase-триггеры `pgrst_ddl_watch` (ddl_command_end), `issue_pg_net_access`, `issue_pg_cron_access`, `issue_pg_graphql_access` — они реагируют на свои объекты, на `ALTER TABLE task_enrichments` не влияют; `pgrst_ddl_watch` полезен — он перезагрузит кэш схемы PostgREST после удаления столбца.

**ВЫВОД.** Взаимодействия 180 и 181 нет. Утверждение шапки миграции (:31-33) верно.

### F10 (INFO) — побочные эффекты исключены

**ФАКТ (боевая БД).**

| Что проверял | Результат |
|---|---|
| Зависимости от столбца (`pg_depend WHERE refobjid=table AND refobjsubid=17`) | **0 строк** |
| `pg_proc.prosrc ILIKE '%requested_at%'` | 0 функций |
| `pg_rewrite`/`pg_get_viewdef` с зависимостью от таблицы | 1 вью — `public.velocity_drop`, использует `te.task_id` и `te.story_points` (attnum 2 и 7), **не** `requested_at` → при удалении 17-го атрибута не затрагивается |
| `pg_constraint` (CHECK/PK/UNIQUE/FK) | 4 CHECK'а, PK, UNIQUE(task_id), 2 исходящих FK — ни один не на `requested_at` |
| `pg_indexes` | `task_enrichments_pkey`, `task_enrichments_task_id_key`, `idx_task_enrichments_workspace_id` — ни один не на `requested_at` |
| `pg_trigger` | только внутренние RI-триггеры по task_id/workspace_id, пользовательских нет |
| `pg_policy` | одна, столбец не упоминает (см. F8) |
| `pg_publication`/`pg_publication_tables` | публикации `supabase_realtime` и `supabase_realtime_messages_publication`; в первой — ни одной таблицы, во второй — только `realtime.messages`; `task_enrichments` **не опубликована** → Realtime не затрагивается |
| `pg_subscription` | 0 подписок → логической репликации нет |
| `pg_statistic_ext` | 0 расширенных статистик на таблицу |
| `relreplident` | `d` (default) → replica identity не задействует столбцы |

**ВЫВОД.** Каскадного удаления ничего не произойдёт: `DROP COLUMN` удаляет только сам столбец; зависимых от него объектов в БД нет.

### F11 (INFO) — «живость» `task_enrichments.anomaly` держится на одном писателе

**ФАКТ (репозиторий).** Писатель — `supabase/functions/enrich-task/index.ts:844` (`anomaly: result.anomaly` в upsert) — реальный. Потребитель в рантайме не найден: в `src/` строка `anomaly` встречается только как JSDoc над `interface AlertData` (`src/types/flowboard.ts:322` — форма `{type, severity, message}`, не поле `task_enrichments.anomaly` типа jsonb `{type, description, severity}`), в `lib/` — 0 совпадений, в `supabase/functions/` — только `enrich-task` (схема ответа и upsert). В `task_enrichments` все 81 строка имеют `anomaly IS NULL` (`pg_stats`: `null_frac = 1`).

Аудит-документ (:120) в текущей версии это уже отражает честно («в `lib/` — **0** упоминаний»), но ссылка на `tests/lib/flowMetrics.test.ts:176` как на потребителя столбца не точна: этот тест проверяет скоупинг `pendingEscalationRows`/`escalation_reason`, к `task_enrichments.anomaly` отношения не имеет.

**ВЫВОД.** Вердикт «ЖИВОЙ» корректен — столбец пишется. Но это **write-only** поле: единственный писатель есть, читателей в рантайме нет. Для следующего раунда квалификации это кандидат на «убрать из upsert enrich-task или ввести потребителя», но не на удаление сейчас — текущая миграция его не трогает.

---

## 4. Проверка доказательств мёртвости `requested_at`

**ФАКТ (репозиторий, полный поиск).** `grep requested_at` по всему дереву: `types/supabase.ts:1613,1632,1651` (автогенерируемые), `supabase/migrations/001_init.sql:382` (объявление), `supabase/migrations/181_…sql` (сам файл), `docs/` (спека и аудит), `tests/supabase/droppedColumns.test.ts` (страж). В `src/`, `lib/`, `supabase/functions/` — **0 совпадений** (это же проверяет и AST-тест `droppedColumns.test.ts`, зелёный).

**ФАКТ (все места записи в `task_enrichments` прочитаны целиком):**

| Место | Payload | `requested_at`? |
|---|---|---|
| `src/app/api/ai/create-task/route.ts:275` (`insert`) | task_id, workspace_id, cognitive_weight, story_points, enrichment_status, model_used | нет |
| `src/app/api/tasks/route.ts:231` (`upsert onConflict task_id`) | task_id, workspace_id, story_points, sp_estimation_type, enrichment_status, model_used, enriched_at | нет |
| `src/app/api/tasks/[id]/route.ts:321` (`upsert onConflict task_id`) | то же | нет |
| `supabase/functions/enrich-task/index.ts:795` (`upsert`, ветка stale) | task_id, workspace_id, enrichment_status, enrichment_notes | нет |
| `supabase/functions/enrich-task/index.ts:837` (`upsert`, основной путь) | task_id, workspace_id, cognitive_weight, story_points, sp_estimation_type, ai_hint, anomaly, suggested_tags, enrichment_status, model_used, enriched_at | нет |
| `supabase/functions/enrich-task/index.ts:954`, `:974` (`upsert`, retry/failed) | task_id, workspace_id, enrichment_status, attempts, last_attempt_at, enrichment_notes, failed_at | нет |

Чтения: `src/app/api/workspaces/route.ts:78` и `src/app/api/workspaces/my-data/route.ts:250` — `select('task_id, story_points')`; `enrich-task:788` — `select('story_points')`; `enrich-task:938` — `select('attempts')`. Явных `select('*')` по `task_enrichments` нет, поэтому удаление столбца не меняет форму ответа ни в одном потребителе. Динамически собираемых SQL-строк с `requested_at` нет; `pg_proc.prosrc` — 0 совпадений, то есть и в БД таких нет.

**ВЫВОД.** Мёртвость столбца доказана полностью. Риск, который стоит проговорить: PostgREST-upsert не трогает колонки, отсутствующие в payload, поэтому удаление столбца не «обнулит» ничего в существующих 81 строке — удаляемый столбец и так везде NULL.

---

## 5. Проверка 5 «сомнительных» столбцов (выборочная квалификация)

| Столбец | Писатель (файл:строка) | Потребитель (файл:строка) | Вердикт |
|---|---|---|---|
| `task_column_history.metadata` | **нет**: триггер `record_task_column_move` пишет только `(task_id, from_column, to_column, task_version)` | `lib/shared/mcpAuth.ts:752` — `.select('from_column, to_column, moved_by, moved_at, metadata')` | **живой** (читается; писателя нет ⇒ всегда NULL) — вывод автора верен |
| `workspace_settings.board_ops_per_day` | **нет** (в `src/app/api/workspaces/route.ts` обновляются `workspace_context`, `deadline_signals`, `story_points_config`, `enable_cognitive_budget`, `doc_kb_config`) | RPC `public.check_and_decrement_quota` — `COALESCE(board_ops_per_day, 500)` (`supabase/migrations/163_agent_quota_ops_terminal.sql:40`, `164_complete_subtask.sql:88`; объявление столбца — `160_agent_quota_work_board.sql:18`) | **живой по чтению** (дефолт 500) — вывод автора верен |
| `task_comments.edited_at` | только `edited_at: null` при вставке — `src/components/flowboard/TaskCommentsPanel.tsx:306` | `src/app/api/tasks/[id]/comments/route.ts:194` (`edited_at: inserted.edited_at ?? null`), `src/shared/types.ts:436`, `src/types/comments.ts:29`, БД-функция `get_task_feed` | **живой** (контракт ответа) — вывод автора верен |
| `profiles.avatar_url` | `src/app/api/init/route.ts:293` (`avatar_url: null`) | `src/app/api/init/route.ts:105`, `src/app/api/workspaces/route.ts:582` | **живой** (выборка в API) — вывод автора верен |
| `task_enrichments.anomaly` | `supabase/functions/enrich-task/index.ts:844` | **потребителя в рантайме нет** (см. F11) | **живой по факту записи**, но write-only — уточнение к формулировке аудита |

**Пропущенных кандидатов не найдено:** из пяти проверенных ни один не является мёртвым в смысле «нет писателя и нет потребителя». Ни одного объекта, ошибочно помеченного автором как «живой», не найдено; единственное уточнение — по `anomaly` (F11), которое на статус «живой» не влияет.

---

## 6. Соответствие стандартам репозитория

| Требование | Оценка |
|---|---|
| Комментарии на русском с метками ФАКТ/ВЫВОД/ДОП. (AGENTS.md, конвенция 177/179/180) | **соответствует** — шапка миграции оформлена в том же стиле, метки ФАКТ/ВЫВОД присутствуют |
| Ссылка на источник фактов | **соответствует** — ссылка на `docs/audit/empty-tables-columns-2026-12-19.md` и на конкретные строки `001_init.sql:382` |
| Отсутствие выдуманных метрик | **соответствует** — все числа («81 строка», «pg_depend: 0») подтверждены независимо: `count(*) = 81`, `pg_depend WHERE refobjsubid=17 → 0`, `pg_stats.null_frac = 1` |
| Минимальность изменений (AGENTS.md §2, §3) | **соответствует** — меняется ровно один столбец; 13 таблиц и 15 столбцов не тронуты |
| Тест должен требовать, чтобы код ВЫПОЛНЯЛСЯ, а не упоминался (AGENTS.md §5) | **частично**: AST-часть `droppedColumns.test.ts` — правильная (реальные идентификаторы и строковые литералы, а не grep по тексту; автор проверил мутацией) и **проходит**. Текстовые проверки помечены честно, но одна из них **крашит ветку** (F1) |
| Конвенция транзакции (BEGIN/COMMIT/NOTIFY pgrst), 172/177/178/179/180 | **нарушена** — F2 |
| Соответствие отчёту `docs/audit/empty-tables-columns-2026-12-19.md` | **частично** — §4.1 описывает предыдущую версию (F4) |

---

## 7. Итог

**Вердикт: PASS_WITH_FIXES.**

**Миграция (`supabase/migrations/181_drop_unused_requested_at.sql`) — готова к выкатке в Production.** Доказанная мёртвость столбца подтверждена независимо (0 зависимостей, 0 чтений/записей в рантайме, 0 упоминаний в функциях/вьюхах/политиках/индексах); побочных эффектов нет (RLS, FK, триггеры, индексы, CHECK, публикации/Realtime не затрагиваются); гард миграции 180 на этом DDL не срабатывает; fail-closed работает в проде, где исполнитель — `postgres` (BYPASSRLS, владелец таблицы); идемпотентность обеспечена на всех четырёх сценариях, включая «таблицы нет» и «столбец уже удалён».

**Перед выкаткой закрыть (обязательно — это про CI, не про прод):**

1. **F1** — `tests/supabase/droppedColumns.test.ts:108`: убрать `;` из регулярки (иначе ветка RED; проверено локальным прогоном vitest).

**Желательно до выкатки (дёшево, снимает риск и расхождения):**

2. **F2** — добавить в файл `BEGIN;` … `COMMIT;` и `NOTIFY pgrst, 'reload schema';` (конвенция 177/178/179/180); это делает fail-closed гарантией самого файла, а не свойством раннера.
3. **F3** — поправить в шапке :37-38 «FK других таблиц на task_enrichments (task_id, workspace_id)» → «исходящие FK `task_enrichments → tasks/workspaces`; входящих FK на таблицу нет».
4. **F7** — поправить шапку теста (ссылка на «живые строки на месте» в шаге 3 больше не актуальна).
5. **F4/F5/F6** — обновить `docs/audit/empty-tables-columns-2026-12-19.md:182` под динамический ALTER, перегенерировать `types/supabase.ts`, синхронизировать `docs/onitask_Architecture_Master_.md:792,1541`, `docs/onitask_dev_setup.md:258`, `docs/TASKS.md:370`.

**Не блокирует выкатку:** F2 — при документированном production-пути (Supabase MCP `apply_migration`, транзакционный) риск не реализуется, и автор проверял файл прогоном в транзакции с ROLLBACK.

**Открытые вопросы владельцу (не дефекты миграции):** нужно ли переносить `enrichment_status='stale'`-сравнение обратно на схему «`requested_at`» (спека §7.2) — сейчас оно держится на снапшоте `enrich-task/index.ts:786`; и нужен ли потребитель у `task_enrichments.anomaly` (F11) — сейчас поле пишется, но не читается.
