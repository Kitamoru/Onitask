# Актор перемещения в task_column_history + удаление мёртвого metadata (2026-12-19)

Production: Supabase ref `atarmvtzvlwhkheeabeb`. Все «ФАКТ» сняты с боевой БД 2026-12-19.

## Решение владельца

«Да, погнали» — чинить `task_column_history.moved_by` и удалить мёртвый `metadata`, плюс
мелкая правка UI в карточке «Ориентиры времени для Story Points».

## Что было сломано

**ФАКТ.** В `task_column_history` 365 строк, и:

| Столбец | Ненулевых значений |
|---|---|
| `moved_by` | **0** |
| `metadata` | **0** |
| `task_version IS NULL` | 0 |

**ФАКТ.** Писатель ровно один — триггер `record_task_column_move()` (BEFORE UPDATE на `tasks`),
он вставляет только `(task_id, from_column, to_column, task_version)`.

**ФАКТ.** Последствия:

1. **Лента активности.** `get_task_feed()` читает `h.moved_by` и подставляет
   `COALESCE(w.display_name, 'Система')` ⇒ **все перемещения подписаны «Система»** — человек и
   агент в ленте неразличимы.
2. **Метрика.** `worker_switch_metrics` (питает VIEW `attention_risk_pulse`) считает
   `WHERE moved_by IS NOT NULL` ⇒ **всегда 0**; в `attention_risk_score` это множитель ×10,
   то есть переключения исполнителей в риск не попадали вообще.
3. **Два индекса по всегда-NULL колонке**: `idx_task_column_history_moved_by` и
   `idx_task_column_history_moved_by_date` (partial).
4. **Читатель `metadata` в приложении** (исправлено по итогам ревью):
   `getTaskColumnHistory` (`lib/shared/mcpAuth.ts`) выбирал `metadata` из истории.
   После удаления столбца PostgREST ответил бы 42703, ошибка глоталась в
   `if (error) return []` — и агент получил бы пустую историю перемещений.

**ФАКТ.** Обещание контракта не было реализовано: `001_init.sql:298` и
`docs/onitask_mcp_contract_.md:606` говорят «`moved_by` заполняется Route Handler отдельным
UPDATE после INSERT» — такого кода не было ни в одном пути.

## Почему актора не может проставить триггер

**ФАКТ.** Все серверные клиенты приложения ходят с **service_role**: `createServerClient()`
(`lib/supabase.ts:29`) и `getSupabaseClient()` (`lib/shared/mcpAuth.ts:69`). В БД нет ни JWT
актора, ни сессии — триггеру неоткуда взять инициатора.

Вариант «передавать актора через session-GUC» отклонён намеренно: при пуле соединений значение
может утечь из одного запроса в другой (другая доска, другой пользователь) — для аудита это
неприемлемо.

## Сделано

### 1. Миграция `supabase/migrations/182_task_column_history_actor.sql`

* удаляет `task_column_history.metadata` (писателей и читателей нет; причина агента и так пишется
  в `agent_events.metadata`);
* создаёт UNIQUE-индекс `idx_task_column_history_task_version (task_id, task_version) WHERE
  task_version IS NOT NULL` — инвариант «одна запись истории на одну версию задачи».

**ФАКТ.** Инвариант держится на данных: дублей `(task_id, task_version)` — 0.
**ФАКТ.** Версия в истории — это версия задачи **после** перемещения: `bump_task_version()`
(BEFORE UPDATE) делает `NEW.version := OLD.version + 1` и срабатывает раньше
`record_task_column_move()` (алфавитный порядок имён триггеров: `trg_bump_task_version` <
`trg_record_task_column_move`). Инкремент безусловный ⇒ по `(task_id, task_version)` перемещение
находится однозначно, а UPDATE актора задевает ровно одну строку.

Fail-closed: удаление `metadata` — только если в столбце нет ненулевых значений; создание
UNIQUE-индекса — только если дублей нет, иначе миграция падает.

### 2. Простановка актора: `lib/shared/taskMoveActor.ts`

Один хелпер на все пути: UPDATE `task_column_history SET moved_by = <worker.id>` с фильтрами
`(task_id, task_version)` и `moved_by IS NULL` (первый писатель выигрывает, чужую атрибуцию не
затираем). Ошибка простановки **не ломает перемещение**: пишется предупреждение в лог, строка без
актора читается как «Система».

### 3. Точки вызова (10 вызовов в 8 файлах)

| Путь | Актор | Откуда взята версия |
|---|---|---|
| `PATCH /api/tasks/[id]` (человек, доска) | `actor.id` (`getActiveWorkerInWorkspace`) | версия из вернувшейся строки UPDATE |
| `POST /api/tasks/[id]/submit` (сдача) | worker по `source_id = профиль` | `submit_task` → `new_version` (RETURNING version) |
| `POST /api/tasks/[id]/review` (ревью) | `actor.id` | `p_version + 1` (RPC держит строку на FOR UPDATE, bump ровно +1) |
| bot webhook: «Согласовать» / «Вернуть» (Telegram) | worker по `telegram_id` | `task.version + 1` |
| bot webhook: возврат с причиной (Telegram) | worker по `telegram_id` | `taskRow.version + 1` |
| `move_task` (агент, MCP) | `agentWorkerId` | версия из RETURNING UPDATE |
| `handoff_task` (агент, MCP) | `agentWorkerId` | версия из RETURNING UPDATE (только при `move_to_column`) |
| `undo` (агент, MCP) | `agentWorkerId` | версия из RETURNING UPDATE (только если патч меняет колонку) |
| `ops_lease` (агент, ops) | `resolveAgentWorkerId` | `job.task_version` |
| `ops_terminal` (агент, ops) | `resolveAgentWorkerId` | `p_task_version + 1` (колонку меняет только `outcome='review'`) |

### 4. UI: «Не выбрана» в Story Points

`src/components/desk-create/StoryPointCostCard.tsx` — селект выбора эталона в режиме просмотра был
`disabled`, но с белым текстом (`text-text`) и выглядел активным. Добавлено
`disabled:cursor-not-allowed disabled:opacity-40` — конвенция desk-ui для заблокированных полей
(`Stepper.tsx:52`, `DocumentsCard.tsx:205`).

## Чего НЕ сделано и остаточные риски

* **Каскадные триггеры** (`cascade_unblock`, `reblock_downstream_from_reopened_task`,
  `merge_subtask_on_done`, `sync_task_blocked_state`) **колонку не меняют** — проверено на боевой
  БД (тела функций не содержат `SET "column"`). Значит, строк истории они не создают и проставлять
  им актора не нужно: покрытие путей, реально создающих запись истории, полное.
  *(Первая редакция этого отчёта утверждала обратное — поправлено после ревью.)*
* **Гонка сохранена** (Master §6.3, Medium, принята осознанно): простановка идёт отдельным UPDATE
  после перемещения, а не в одной транзакции. При обрыве между UPDATE задачи и UPDATE истории
  строка останется без актора ⇒ аналитика слегка занижена, бизнес-логика не затронута.
* **История до 2026-12-19** (365 строк) остаётся без актора: восстановить инициатора задним числом
  нельзя.
* `ops_terminal`: версия вычисляется как `p_task_version + 1` — детерминировано (CAS-проверка в
  RPC + безусловный инкремент), но при появлении новых AFTER-триггеров, меняющих ту же задачу,
  правило нужно перепроверить.

## Тесты (исполняют код, AGENTS.md §5)

* `tests/lib/taskMoveActor.test.ts` (3) — настоящий хелпер против фейкового клиента: payload
  UPDATE и три фильтра; без актора/версии — запроса в БД нет; ошибка БД не бросается наружу.
* `tests/api/tasks/moveActor.test.ts` (2) — настоящий `PATCH /api/tasks/[id]`: в фейковый клиент
  уходит UPDATE в `task_column_history` с `moved_by` и фильтрами `(task_id, task_version,
  moved_by IS NULL)`; без смены колонки история не трогается.
* `tests/components/deskCardsLayout.test.ts` (+2) — рендер `react-dom/server`: в режиме просмотра
  у селекта есть атрибут `disabled` и класс `disabled:opacity-40`; в режиме редактирования
  атрибута нет.

**Мутационная проверка** (фича выключена ⇒ тест падает): отключён вызов простановки в PATCH —
падает `moveActor.test.ts`; `moved_by: null` вместо актора в хелпере — падает
`taskMoveActor.test.ts`; убран `disabled:opacity-40` — падает `deskCardsLayout.test.ts`.
Файлы после проверки восстановлены побайтово.

Полный прогон: **133 файла / 1418 тестов passed**, `npx tsc --noEmit` — 0 ошибок.

## Ревью бекендер-агентом (2026-12-19)

Вердикт: **PASS_WITH_FIXES**, P0 нет. Отчёт агента: `docs/audit/migration-182-review-2026-12-19.md`.

**P1 (исправлено).** Читатель `metadata` в приложении (`lib/shared/mcpAuth.ts`) — см. выше.
Убрано из выборки и из типа ответа (`lib/shared/types.ts`, контракт `get_task_context`).
Регресс-гард добавлен в `tests/lib/agentTaskColumnHistory.test.ts`: фейк имитирует 42703, если
читатель выберет удалённый столбец, — тест падает на пустой истории (проверка поведением, не
текстом).

**P2 (исправлено).**
* Хелпер различает «проставлено» и «тихий no-op»: добавлен `.select('id')`, при 0 обновлённых
  строк пишется предупреждение и возвращается `false` (раньше no-op неотличим от успеха).
* Миграция 182 проверяет **уникальность** индекса (`pg_index.indisunique`), а не только его имя:
  индекс с тем же именем, но без UNIQUE, больше не проходит молча.

**P2 (не чинил, вне объёма).**
* `anon`/`authenticated` держат табличные INSERT/UPDATE/DELETE на `task_column_history` —
  перекрыто только RLS (политик на запись нет). Это defense-in-depth, отдельная миграция с REVOKE.
* Метрика `attention_risk_pulse` оживает (была всегда 0) — у пользователей могут появиться бейджи
  «⚠ Риск N». Продуктовое решение владельца + мониторинг первого дня.
* Корректность UNIQUE-индекса связана с безусловным `bump_task_version` — это зафиксировано в
  Master §6.3.

## Выкатка

1. Миграция в репозитории — сделано (`182_task_column_history_actor.sql`).
2. Ревью бекендер-агентом — сделано (`PASS_WITH_FIXES`), P1 и два P2 исправлены.
3. Порядок (по ревью): **сначала деплой приложения** (с правкой читателя), **затем миграция 182**.
   Обратный порядок тихо ломает чтение истории агентом.
4. Применение миграции к Production — **сделано 2026-12-19, 23:30 МСК** (решение владельца: «Ок, деплоим на прод 182»).

### Как применено (Production, 2026-12-19 23:30)

* **Безопасный dry-run** (`dryrun-safe.mjs`): файл прогнан в `BEGIN … ROLLBACK` (вырезанные
  standalone BEGIN/COMMIT, отказ при остаточном COMMIT). Прогон чистый; после него схема не изменилась:
  столбец `metadata` на месте, индекса нет, строк истории 365 ⇒ откат сработал.
* **Идемпотентность:** второй dry-run — тоже чистый, состояние снова не изменилось.
* **Применение** — файл из репозитория как есть (md5 `19655a5506ea3cc00fc4895e590bffa1`, совпадает с
  apply181-процедурой), Management API, HTTP 201.
* **Журнал:** `supabase_migrations.schema_migrations` → `20261219233000 / 182_task_column_history_actor`
  (statements: md5 тела, как у 179–181).
* **Проверка после применения:** `task_column_history.metadata` — 0 (удалён); состав таблицы — 7 колонок
  (было 8); `idx_task_column_history_task_version` —存在 и `indisunique = true`, `indisvalid = true`;
  строк истории — 365 (потерь нет); `moved_by IS NOT NULL` — 0 (перемещений после деплоя фичи ещё не было).
* **Читателей удалённого столбца в БД нет:** `get_task_feed` и `get_workspace_core` упоминают `metadata`,
  но это `agent_events.metadata` и `tasks.metadata` — истории они не касаются.
* **Прод-приложение:** smoke штатный (`400 missing_init_data`), сборка клиента совпадает с серверной.
