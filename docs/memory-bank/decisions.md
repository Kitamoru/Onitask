## ADR-2026-09-30: Подзадача = строка в `tasks` с `parent_task_id` (SUB-01)

### Вопрос

Как реализовать подзадачи: отдельная таблица `task_subtasks`, jsonb-поле
в `tasks.metadata`, или строка в `tasks` с признаком родителя?

Требование владельца: «меня бесит, что для подзадачи нужно создавать новую
задачу». Подзадача должна уходить исполнителю в стрим + в ТГ, иметь
сокращённую форму, проходить ревью и сливать результат в родителя.

### Решение

**Подзадача — строка в `tasks` с `parent_task_id` + `subtask_index`**
(миграции 139–141). Отдельные сущности для чеклиста/подзадач не вводим.

### Обоснование (из разбора существующего кода)

1. **Весь контур уже построен на `tasks.id`.** Стрим (`streamFilter.ts`),
   TG-уведомление (`trg_task_assignment_notify`), сдача (`submit_task`),
   ревью (`review_action`), вложения (`task_attachments`), комментарии
   (`task_comments`), права (`getTaskPermission`), Realtime — всё это уже
   работает для строки в `tasks`. Отдельная таблица означала бы переписать
   каждый пункт заново.
2. **Отдельная таблица отвергнута:** потребовала бы дублирования
   жизненного цикла целиком. jsonb в `metadata` отвергнут по той же
   причине — там не было бы ни ревью, ни вложений, ни комментариев.
3. **«Чеклист задачи» оказался фикцией.** `ToggleSwitch` писал
   `metadata.checklist = []`, и это поле не читал никто: 42 ключа в проде,
   у всех пустой массив, непустых 0. Переименование в «Подзадачи» не имеет
   легаси-миграции данных (ключ вычищен в 139).

### Ключевые технические решения

| Решение | Почему |
|---|---|
| `task_number` у подзадачи = **NULL** | `next_task_number` считает `MAX(task_number)` — NULL не оставляет дыры в нумерации. `display-id` = `ONI-42-SUB-1`, собирает `task_full_id()`. |
| Отдельная ветка в `find_task_by_full_id` | `split_part(id,'-',2)::int` на `ONI-42-SUB-1` даёт `42` — функция молча вернула бы **родителя** на запрос подзадачи. |
| Гард в `enqueue_duplicate_check` | 10 подзадач = 10 дубль-джобов; «Написать текст» всегда «похоже» на родителя. |
| Фильтр `parent_task_id IS NULL` в 8 вьюхах + 2 функциях | Подзадачи не самостоятельные задачи (см. ниже). |
| `reviewer_id` подзадачи = автор **родителя** | См. «Правки владельца». |

### Подзадачи не создают нагрузки (решение владельца по A-9)

Владелец: «не считаем нагрузку, он ее наследует». Фильтр стоит в:

- вьюхи: `attention_risk_pulse`, `review_backlog`, `stuck_tasks`,
  `bottleneck_columns`, `overloaded_workers`, `orphan_blockers`, `stale_blocked`
- функции: `get_workspace_operational_context()` (**критично** — уходит в
  промт: LLM считала бы объём по пунктам одной задачи),
  `deadline_notify_tick()`

**Исключения, где подзадачи ОСТАВЛЯЕМ осознанно:**

- `pending_escalations` — эскалация пункта блокирует родителя, оператор
  должен её видеть. Это событие, а не накопитель нагрузки.
- `attention_risk_pulse.context_switches_today` — смена статуса подзадачи
  реальное действие человека.
- Триггеры `task_started` / `task_review` / `task_done` — уведомления
  подзадач нужны.

### Правки владельца (2026-09-30)

1. **Авто-закрытие родителя — отменено.** Родитель закрывается как обычно,
   со своим общим результатом на ревью. `metadata.subtasks_completed` и
   баннер не вводятся.
2. **Ревьюер подзадач — всегда автор родительской задачи.** Поэтому
   `reviewer_id` подзадачи ставится явно, а не полагается на fallback
   «reviewer не назначен → решает автор».
3. **Назначение AI-агенту — только в будущей версии** (v1: `type='human'`).

### Почему `reviewer_id` нужно ставить явно

При `reviewer_id IS NULL` открывается обход, который REV-02 закрыл только
для задач с назначенным ревьюером:

- `isReviewBypassBlocked` (`reviewDecision.ts:90`) закрывает вход в
  «Сделано» мимо ревьюера **только если ревьюер назначен**;
- гард в `PATCH /api/tasks/[id]` (`route.ts:183`) проверяет только переход
  **из** `review`;
- `review_state_check` (миг. 049) срабатывает только на входе в `review`.

Итог: с `reviewer_id IS NULL` исполнитель подзадачи мог перетащить её из
`backlog` прямо в «Сделано» — без ревью, без слияния результата. С явным
`reviewer_id = parent.created_by` путь закрыт.

**Край:** `parent.created_by` может быть NULL (FK `ON DELETE SET NULL`) или
агентом. `review_action` требует `type='human'` от актора (миг. 086) —
ревьюер-агент заблокировал бы approve навсегда. Поэтому `reviewer_id`
ставится только если родительский автор — человек; иначе NULL + путь
`review_pending` (owner/admin форс-мейдж).

## ADR-2026-09-30: Комментарий о результате подзадачи — `source='subtask'`

### Вопрос

Чем помечать комментарий «результат подзадачи слит в задачу», чтобы лента
покрасила его, но не смешала с уже существующими двумя особыми значениями?

### Решение

Новое значение `task_comments.source = 'subtask'` + предикат
`isSubtaskArtifact()` в `reviewDecision.ts`. Amber-бордер в
`TaskCommentsPanel`.

### Обоснование

Три уже существующих `source` не подходят:

- `'result'` (миг. 136) — зелёный, ровно один итог на **задачу**;
- `'review'` — циановый, пишет `review_action` (approve/fix);
- `'agent'` — обычные реплики агента, красить нельзя (см. комментарий
  в миг. 136: покраска `'agent'` залила бы и `details`).

Отдельное значение снимает неоднозначность: «результат подзадачи» ≠
«итог задачи» — их в ленте родителя может быть несколько.

### Последствия

- Миграция 141 расширяет CHECK-констрейнт `task_comments_source_check`.
- Копирование комментария по клику (amber-пузырь) — общий UX для всех
  пузырей ленты, не специфично для подзадач.

## ADR-2026-09-29: Задачи, уходящие агенту, не обогащаются (F-03)

### Вопрос

Нужно ли обогащение (F-03 / `enrich-task`) задачам, которые сразу уходят
внешнему агенту — тем, что работают через `ops_lease → агент → ops_terminal`?

### Решение

**Нет.** При создании задачи с исполнителем-агентом (`workers.type='agent'`)
задача НЕ ставится в `enrichment_queue`. Вместо этого пишется детерминированная
строка `task_enrichments` (`enrichment_status='done'`,
`model_used='deterministic'`), как при `strategy === 'skip'`.

### Обоснование (измерено, а не рассуждено)

1. **Пользы для агента ноль.** `TaskRow` в `agent-runtime/index.ts:163` и ответ
   `get_task_context` (`lib/domain/agent/getTaskContext.ts:213`) не запрашивают
   `cognitive_weight`, `story_points`, `clarity_score`, `complexity`,
   `suggested_tags` вообще. Единственное потенциально полезное поле — `ai_hint` —
   читается как `request.task.metadata?.ai_hint` (`provider.ts:263`), то есть из
   `tasks.metadata`, а обогащение пишет его в `task_enrichments.ai_hint`.
   Проверено на данных: `tasks.metadata ? 'ai_hint'` → **0 задач** за всю
   историю, при `task_enrichments.ai_hint` → 42. Разные таблицы, подсказка
   физически не доходит до промта.
2. **Вреден.** Каждая задача — отдельный вызов LLM, среднее lock→done 16.9 с.
3. **Активно вредит.** `enrich-task` делает `UPDATE tasks SET cognitive_weight`,
   а `trg_bump_task_version` инкрементит `version` **безусловно**, на любой
   UPDATE. Между `ops_lease` и `ops_terminal` версия успевает уехать, и CAS в
   `ops_terminal` отвергает результат: `version_conflict`, ответ агента теряется,
   `response_digest` пуст — диагностировать нечего. Это и произошло с ONIT-45
   2026-09-29 (лиза v1, enrich в 06:08:28, terminal отверг в 06:08:28).
   То есть сейчас эффект обогащения на работу агента **отрицательный**.

### Почему не «не обогащать, пока claimed»

Так задача осталась бы без `cognitive_weight`/`story_points` навсегда — они
нужны UI (A-9 Cognitive Budget, спринты, velocity) и человеку. Плюс гонка
осталась бы со стороны `ops_terminal`, который тоже пишет в `tasks`.

### Почему не «починить доставку `ai_hint`»

Отдельное решение. Пока не сделано, агент не видит подсказку вообще, и
предполагать, что она ему нужна, оснований нет. Если понадобится — доставка
правится отдельно, а не отменой этого ADR.

### Смежное и не решённое здесь

`bump_task_version` остаётся безусловным: он ломает CAS и для будущих фоновых
писателей, не только для enrich. Обходной путь для агентских задач снимает
самый частый случай, но не класс. Предложенный фикс класса — сузить триггер до
колонок состояния (`column`, `assigned_to`, `title`, …) — не применён; требует
миграции `139` и `ops_terminal_smoke.sql` перед релизом.

### Обновление 2026-12-30: класс-фикс применён (миграция 210)

Вместо сужения триггера по колонкам введён явный transaction-local флаг
`onitask.skip_version_bump` и service-role RPC `apply_task_enrichment` /
`apply_task_embedding`; `enrich-task`, `task-embed`, а также производные
обновления `is_blocked` (`cascade_unblock`, `reblock_downstream_from_reopened_task`)
больше не поднимают `tasks.version`. Пользовательские и ops-пути не изменены.
Hosted-runtime при `version_conflict` делает один guarded retry, затем
`ops_nack('other')` + очистку вложений прогона. Детали:
`docs/tech-solutions/2026-12-30-ops-terminal-version-race.md`.

### Последствия

- `cognitive_weight` и `story_points` агентских задач = `null`. **Заметное
  отличие от «ни на что не влияет»:** обе метрики считаются по workerId
  **без фильтра по типу** — проверено в коде:
  · `cognitiveLoadForWorker` (`flowMetrics.ts:163-171`) суммирует
    `cognitive_weight` по `assigned_to = workerId`, `type` не смотрит;
  · `completedSP` / `sp_per_day` (`flowMetrics.ts:220-226`) — то же для
    `story_points` по `done`-задачам.
  То есть раньше агентские задачи попадали в обе метрики воркера-агента, а
  теперь дают `numberValue(null)` → 0. **Влияние ограничено самим агентом:**
  в UI карточка агента показывает throughput, а не SP/д и не cognitive budget
  (`FlowBoard.tsx:686-690`; метрики людей фильтруются по `type === 'human'`
  в `flowboard/page.tsx:203`), поэтому видимые метрики людей не меняются.
- Экономится один вызов LLM на каждую агентскую задачу.
- Исчезает источник гонки CAS в этом контуре.
- Тесты: `tests/api/ai/createTask.test.ts` — агентский путь не ставит
  `enrichment_queue`, человеческий ставит (страховка от перебора). Проверено
  мутацией: откат условия роняет ровно агентский тест.

### Если понадобится velocity по агентам

Отдельное решение: считать `story_points` для агентских задач детерминированно
(без LLM) либо вернуть фильтр `type === 'human'` в velocity. Сейчас не делаем —
источника истины для «сколько стоит задача агента» нет, а спорить об этом
дешевле на цифрах, чем в ADR.

### Обновление 2027-01-02: пересмотр отклонён (ai_hint v2, миграция 226)

В ТР `docs/tech-solutions/2027-01-02-ai-hint-refactor.md` обсуждался пересмотр ADR (доставка `ai_hint` из `task_enrichments` в agent-runtime). Решение пользователя: **ADR-2026-09-29 сохраняется** — задачи с исполнителем-агентом не обогащаются; guard `assigned_to → workers.type='agent'` реализован в `enqueue_task_enrichment` (миграция 226) для INSERT и всех триггеров; ветка `assigneeIsAgent` в `create-task` сохранена (пишет deterministic-строку с `hint_null_reason='skip'`, `prompt_version=NULL`). Отдельный триггер на `assigned_to` в v1 не добавляется.

При этом доставка подсказки починена для задач, которые обогащаются (назначены человеку/без исполнителя): agent-runtime читает `task_enrichments.ai_hint` (fallback `metadata.ai_hint`), `get_task_context` возвращает `task.ai_hint / hint_sources / enriched_at`. Упоминания `provider.ts:263` и `getTaskContext.ts:213` в тексте выше — исторические (до 2027-01-02).

### Обновление 2027-01-02: узкое исключение для agent-created light/skip (миграция 228)

По ТР `docs/tech-solutions/2027-01-02-agent-created-enrichment-policy.md` (решения пользователя 1А/2А/3Б/4А) политика создания MCP-агентом изменена:

- одиночный `create_task` вне inbox без исполнителя → `light` (CW/tags, без RAG/hint/SP);
- батч `create_tasks` (N>1), inbox без явного `column`, агент-исполнитель и явный `skip` → `skip` + deterministic-строка `task_enrichments` (`enrichment_status='done'`, `model_used='deterministic'`, `hint_null_reason='skip'`); ошибка записи строки откатывает задачу;
- человек-исполнитель при создании → `standard`; встроенный ассистент (`created_by` человек) — без изменений;
- `enrich-task` в `light` не считает и не сохраняет task embedding (и не вызывает query embedding/RAG): `contentHash` остаётся для state guard, `model_used=MODEL`.

**Узкое исключение из «отдельный триггер на assigned_to не добавляется»:** миграция 228 добавляет `BEFORE UPDATE OF assigned_to` триггер `trg_tasks_upgrade_agent_enrichment`: agent-created (`created_by → workers.type='agent'`) задача в `light`/`skip` при назначении человека-исполнителя (старый исполнитель NULL или не human) получает `enrichment_strategy='standard'` в рамках того же UPDATE. Не срабатывает для подзадач (`parent_task_id IS NOT NULL`), `column='done'` и при смене стратегии в том же UPDATE. Существующий `AFTER UPDATE` триггер `trg_tasks_enqueue_enrichment_update` расширен колонкой `assigned_to`: он видит `NEW.enrichment_strategy='standard'` и ставит card-job (priority 100, debounce 30с; для inbox job отсекается guard'ом до выхода из inbox). Обычное переназначение standard/человеческих задач job не создаёт. Ручной `skip`, выставленный человеком на agent-created задаче, при назначении человека тоже апгрейдится — осознанный трейд-офф (маркера политики нет). Guard агентского исполнителя сохранён: explicit override не включает обогащение задачи, назначенной агенту.

---

## ADR-2026-09-25: Атрибуция rework по текущему assignee

### Решение

`rework` считается по уникальным задачам с переходом `review → in_progress` внутри
`velocity_window_days`. Задача атрибутируется текущему `tasks.assigned_to` на момент
формирования server read model.

### Почему не `moved_by`

`task_column_history.moved_by` nullable из-за известной race condition при заполнении
истории. Для MVP это может привести к потере части возвратов. Текущий assignee даёт
стабильную, единообразную атрибуцию Worker Sheet; если задача была переназначена,
история возврата относится к её текущему владельцу.

### Последствия

- `rework_count` — количество уникальных task IDs, не количество переходов;
- `rework_rate = rework_count / completed_task_count`;
- окно и tenant scope соответствуют остальному flow metrics;
- изменение семантики на `moved_by` можно сделать отдельной миграцией/ADR после
  устранения race condition в `task_column_history`.

---


## ADR-2026-09-25: Team Story Point calibration via time ranges and done-task references

### Решение

Story Points используют Фибоначчи `[1, 2, 3, 5, 8]` и стандартные ориентиры времени
`1–2 / 2–4 / 4–8 / 8–16 / 16–32 часов`. Команда может переопределить каждый диапазон.
Для каждого SP разрешён максимум один эталон; UI предлагает только `done` задачи этой workspace,
сервер повторно проверяет tenant/status/уникальность и сохраняет snapshot `task_id/full_id/title`.
F-03 получает калибровку в защищённом data-block: reference → range → generic anchors.
JSONB-миграция не требуется.

---

## ADR-2026-09-25: Workspace evaluation settings gate UI and user-facing metrics

### Решение

`story_points_config.enabled` и `workspace_settings.enable_cognitive_budget` являются
независимыми feature gates. При выключенном контуре его значения не участвуют в
пользовательских метриках и скрыты в Task/FlowBoard/Stream/Worker Sheet.

- Story Points: шкала по умолчанию `[1, 2, 3, 5, 8]`; `hours_per_sp` — необязательная
  team-specific стоимость. Без неё UI показывает только `N SP`, без выдуманных часов.
- Cognitive Weight: F-01 и overload UI скрываются; A-11 attention risk остаётся отдельной
  и рабочей метрикой.
- Sprint gate (`sprint_enabled`) не зависит от SP gate.
- Оценки могут оставаться в БД для аудита и быстрого повторного включения; API не принимает
  скрытые значения от клиента, а read model не использует их в пользовательских агрегатах.

### Последствия

- Story Points не переключаются неявно на часы.
- F-03 может продолжать сохранять обе оценки независимо от видимости.
- `FlowMetricsResponse.evaluation` — единый feature contract для FlowBoard, Stream и Task Sheet.
- Ручной SP сохраняется в `task_enrichments`, а не в `tasks`.

---


## ADR-2026-09-25: Unified task navigation и cross-workspace launch (NAV-01)

### Решение

Telegram `start_param` имеет namespaces `task_`, `flow_` и legacy invite-коды.
Task/flow ссылки резолвятся server-side в `/api/init` с проверкой membership;
`last_active_workspace_id` остаётся fallback, но не определяет task target.
Внутренняя навигация использует UUID (`open_task_id`), а `full_id` — только
внешний Telegram-контракт. `useTaskNavigator` и `DataContext` являются единственными
владельцами переключения workspace и открытия задачи.

### Последствия

- Активная A, задача в B: target B загружается и задача открывается в B.
- `task_*_comments` сразу открывает комментарии.
- Старые `open_task=<full_id>` и invite-ссылки продолжают работать.
- Старый root router удалён, чтобы не было двух владельцев deep-link routing.
- Workspace-load generation guard не допускает stale response A после B.
- Общий Operator Queue на `/boards` и локальный на FlowBoard используют один API,
  но разные scopes: `all` и `workspace_id`.
- Проверки parser/resolver/init/queue/SDK добавлены в Vitest.

---

## ADR-2026-09-25: Risk Pulse read model и границы сигналов (RISK-00)

### Решение

1. `POST /api/flow/metrics` и `POST /api/workspaces/my-data` используют один чистый
   server-side calculator `src/lib/server/flowMetrics.ts`. Это исключает расхождение
   двух реализаций метрик.
2. F-01 и A-11 разные метрики: Risk Pulse «Люди» использует F-01 `used = 3`
   (assigned `in_progress` + reviewer `review`), а `attention_risk_score` из
   `attention_risk_pulse` остаётся риском назначения для badge и pre-flight.
3. Risk Pulse «Процессы» = `review_backlog + stuck_tasks + orphan_blockers`.
   `handoff_chain` не входит в счётчик и остаётся отдельной Agent/Operator-аномалией.
4. Локальный Risk Pulse Flow Board ограничен текущим workspace и приходит в
   `risk`/`riskBreakdown`. `/boards` остаётся отдельной global summary-моделью.
5. `workspace_context` сохраняет канонический лимит 800 символов, совпадающий с DB CHECK.

### Последствия

- DB views `review_backlog`, `stuck_tasks`, `orphan_blockers` и `pending_escalations`
  являются источниками истины для локальных сигналов.
- Клиент больше не должен считать Risk Pulse по красным колонкам или числу
  назначенных исполнителей.
- Следующий шаг `RISK-01` — UI-переключение сигналов и drill-down; `RISK-09`
  теперь означает только отображение `orphan_blockers` в готовом breakdown.
- Новых миграций для RISK-00 не требуется.

---

## ADR-2026-09-25: «Попробовать снова» вместо «Разрешить» (AGENT-03)

### Решение

Основной сигнал Risk Pulse остаётся **«Эскалации»** до пользовательского исследования.
Он открывает workspace-scoped Operator Queue. Primary action карточки — **«Попробовать
снова»**, потому что оно честно описывает результат: создаётся новая попытка AI-агента,
а не просто снимается внутренний флаг. `dispatch_outbox(attempt=1)` и снятие
эскалации выполняет один server-only RPC; actor/workspace резолвятся сервером.
Подтверждение прямо говорит, что история, комментарии и файлы сохраняются.
Заблокированные задачи требуют сначала проверить relations; repeat POST — no-op.

### Последствия

- Hosted Connector и pull/MCP-агент получают одинаково корректный requeue.
- Двойной pending dispatch невозможен по partial unique index.
- Карточка исчезает после success; optimistic UI и board aggregates синхронизируются.
- Термин «Разрешить» остаётся только историческим в старых заметках.

---



## ADR-2026-09-24: «Связанные задачи» без отдельной вкладки (AGENT-04/09)

### Контекст

В `TaskViewEdit` существовал неработающий UI-only toggle, который записывал
`metadata.related_tasks`; реального списка, выбора задач или `task_relations` он
не создавал. При этом DB уже содержал `task_relations`, cycle detection,
`is_blocked` и cascade unblock.

### Решение

1. Отдельную вкладку «Блокировки» не вводим. В «Общем» остаётся постоянный
   блок «Связанные задачи» с двумя направлениями: «Ждёт завершения» и
   «После завершения этой задачи».
2. MVP поддерживает только явный `blocks` (weight 1.0). `spawned_from`,
   `mentions`, semantic related и AI auto-links не смешиваются с блокировками.
3. `task_relations` — единственный источник истины. `is_blocked` выводится из
   наличия незавершённых входящих `blocks`; create/delete/complete/reopen
   синхронизируются на уровне БД.
4. Любой активный участник workspace может создать/удалить связь через
   resource-scoped Route Handler. `workspace_id`, `weight`, `created_by`
   определяются сервером; anon/authenticated не имеют прямого table access.
5. Статусы берутся из `src/lib/taskColumns.ts`: «В очереди / В работе /
   На проверке / Сделано». Старый `done: 'Готово'` в comments feed устранён.

### Последствия

- Карточка может переходить по цепочке связей и возвращаться «Назад».
- `is_blocked` и `version` обновляются атомарно; PATCH-оптимистика не ломается.
- Неисправленный legacy cycle helper обнаружен smoke-тестом и заменён bounded
  recursive CTE; защита теперь реальна для всех writers.
- Полный граф и AI-рекомендации остаются отдельным будущим scope.

---

## ADR-2026-09-22: Agent Connectors — Onitask-as-Runtime для внешних агентов (Stage 15)

### Контекст

Пользователь подключает агента парой «endpoint + API-ключ» (эталон — Drift:
OpenAI-совместимый `/v1/chat/completions`, ключ `dft_…`, синхронный ответ ~8.6 с,
базовый prompt ~13.5k токенов). Onitask должен сам отправить задачу, проверить
исполнение и забрать результат. Прежняя модель требовала внешнего pull-рантайма
(MCP/CLI сам зовёт `ops_lease`), а wake-webhook из миграции `061` был удалён в `072`
как нереализованный — механизма push-доставки не было вообще.

### Решение

1. **Вариант A — Onitask-as-Runtime.** Edge Function `agent-runtime` ведёт тот же цикл,
   что внешний рантайм: `ops_lease → контекст → вызов агента → ops_terminal → ops_ack`.
   Второго пути к `tasks` не появляется: INV-04 (терминал только через ops), INV-09
   (CAS по `version`) и фенсинг (`execution_id` + `runtime_id`) сохраняются.
2. **Доставка: pg_net push** (триггер `AFTER INSERT` на `dispatch_outbox`) в горячем пути,
   **cron-sweeper 30 с** — полнота (потерянный push, `next_poll_at`, осиротевшие прогоны),
   reaper `067` — инвариант. Realtime остаётся wake для pull-рантаймов и live-UI.
3. **Секреты — Vault** (`agent_connector_set/get/delete_secret`), наружу только `secret_hint`
   (INV-19). Ключ агента не покидает сервер и не попадает в логи/дайджесты.
4. **Свой секрет вызова рантайма** (`get_agent_runtime_secret`) + `verify_jwt=false`:
   vault `service_role_key` расходится с env функции (новый формат ключей), а hex-секрет
   не является JWT — обе причины давали 401 (поймано smoke-тестом). Авторизация —
   timing-safe сравнение, вызовы делает только БД (cron/триггер).
5. **UI-канал:** «Добавить агента» открывает `AgentConnectorSheet` (Название/URL/API Key);
   сервер валидирует бесплатным `GET /models` (0 токенов) и только потом создаёт коннектор
   и воркера (`ops_ensure_worker`, INV-04) — «подключения без ключа» и пустых воркеров нет.

### Альтернативы (отклонены)

- **Agent-as-Runtime (B)**: Drift сам вызывает `ops_lease` через наш MCP — доставка зависит
  от «пробуждённости» и дисциплины LLM, а broadcast по канону проекта это wake, не доставка.
  Оставляем как будущий адаптер (`kind='mcp_runtime'`), интерфейс уже заложен.
- **`postgres_changes` как доставка**: нет реплея для offline-потребителей, требует
  RNL/JWT-инфраструктуры, риск RLS-утечек outbox.
- **Always-on раннер на нашей инфраструктуре**: противоречит Canon v1.3 (Runtime — сторона
  пользователя) и добавляет нам аптайм; возможен в P2 для прогонов >400 с.

### Последствия

- Прогон ограничен платформенным wall-clock Edge (150/400 с): свой таймаут режем до 120 с,
  провал → `ops_nack` (requeue либо escalate на `max_attempts`) — «тихого зависания» нет.
- Гарантия at-least-once: дубль прогона возможен, потеря результата — нет (БД источник истины).
- У Drift нет `session_id`/job-id → обрыв соединения = потеря результата прогона (риск R9);
  при появлении async-режима добавляется адаптер `async_task` без изменения схемы.
- Стоимость прогонов оплачивает пользователь своим ключом → лимиты и `usage` в `agent_runs`
  обязательны (stop-cran UC-10 — следующий слайс).

### Факт (2026-09-22)

Миграции `089`/`090`/`091` применены; Edge Function `agent-runtime` v3 задеплоена;
push/sweep → 200, мусорный токен → 401, cron → 200; 33 unit-теста на SSRF/probe и
валидаторы — зелёные; UI-канал собран. Открыто: боевой E2E-прогон (DS-07), статусы и
стоимость в UI (DS-08), MCP-инъекция read-only ключа (DS-09).

---

## ADR-2026-09-11: Реинтродукция @tanstack/react-query — управление серверным состоянием (FILE-09)

**Статус:** принято · **Задачи:** FILE-09 (выполнено), FILE-10/11 (follow-up)

### Контекст

`@tanstack/react-query` и `zustand` были удалены в CLEANUP (28ed059, 2026-09-09) как
неиспользуемые. Проверка git-истории: react-query добавлен в Initial commit и **никогда
не импортировался** (0 импортов в src/ перед cleanup); zustand — один store на 20 строк,
добавлен и откачён в один день (2026-08-07). Т.е. удаляли мёртвые депы, а не работающий
механизм — удаление было корректным.

Позже вскрылись три задачи, требующие кэша серверного состояния: гонка файлов между
задачами (файлы A показывались в шторке B), повторная загрузка манифеста на каждое
открытие, сломанное скачивание в TWA. Для «постоянно открытого серверного состояния»
react-query — канонический инструмент; ручной TTL-кэш переизобретал бы его хуже
(изоляция ключей — самое хрупкое место, и именно его react-query решает by design).

### Решение

- **@tanstack/react-query v5 возвращается** осознанно: attachments — первый потребитель
  (`useQuery` + `['task-attachments', taskId]`), комментарии с пагинацией — второй
  (FILE-10, follow-up **до** коммита зафиксирован в TASKS.md — гарант против
  «зомби-зависимости №2»).
- **zustand НЕ возвращается** — state manager, не query-кэш; для серверного состояния
  не подходит.
- Дефолты QueryClient (TWA-специфика): `staleTime: 60_000`, `gcTime: 30*60_000`,
  `retry: 1` (не штормить при 401 после истечения initData 24ч),
  `refetchOnWindowFocus: false` (focus-события webview ненадёжны).
- Модель триггеров: свои мутации — мгновенно через `setQueryData` + invalidate после
  каскада; внешние писатели (агент/бот/другой юзер) — фоновый refetch по staleTime.
  Живое обновление открытой шторки — Phase 2 (FILE-11, Realtime, требует security-review).
- Скачивание — on-demand подпись (POST `[attachmentId]`, `download: filename`) +
  `Telegram.WebApp.openLink` → fallback `window.open`; signed URL не кэшируются
  и не живут в клиентской памяти.

### Факт (2026-09-12)

FILE-12 выполнен: комментарии — второй гарантированный потребитель React Query
(`useInfiniteQuery`, ключ `['task-feed', taskId]`, optimistic-сабмит и broadcast через
`setQueryData`). «Зомби-зависимость №2» исключена.


### Триггер пересмотра

Если FILE-10 (комментарии) не будет реализован в течение разумного срока после
FILE-09 — реактивировать обсуждение: single-use зависимость против философии
CLEANUP. Третий+ read-ресурс (метрики, воркспейс-документы) — автоматическое
обоснование.

---

## ADR-2026-09-10: Файлы задач — вариант B (Storage + манифест), base64 только транспорт (FILE-01..08)

**Статус:** принято · **Задачи:** FILE-01..08 (TASKS.md Stage 14)

### Контекст

Понадобился обмен файлами агент ↔ человек через Telegram + прикрепление файлов к задачам
(TWA и бот). Два архитектурных решения обсуждены детально:

- **Вариант A:** хранить base64 прямо в `task_executions.attachments` (JSONB) — без bucket.
  Проблемы: раздувание JSONB (3MB → ~4MB на строку), GC `gc_ops_history` (073, 30 дней)
  сжигает файлы вместе с execution, retry `ops_terminal` (version_conflict) дублирует файлы
  без idempotency-ключа.
- **Вариант B (принят):** Storage bucket `task-attachments` (бинарник, приватный) + таблица
  `task_attachments` (манифест). base64 — ТОЛЬКО транспорт для JSON-каналов агента
  (ops_terminal / send_message_to_chat), декодируется на сервере и не хранится.

### Решение

- **F1:** `task_attachments` — манифест (workspace/task/execution/filename/mime/size/path/source/author_type).
  `execution_id` + `UNIQUE(execution_id, filename)` → идемпотентный retry ops_terminal.
  Каскад строк — ON DELETE CASCADE; бинарники — явный `storage.remove()` в `DELETE /api/tasks/[id]`
  (порядок: файлы из Storage → DELETE tasks) + GC-сирот (Phase 2).
- **F2:** reply-маппинг `bot_task_messages` (UNIQUE(chat_id, message_id)) — флоу «reply на карточку + файл →
  прикрепить». Пишут webhook (карточки /task) и bot-notify (task_review/task_done карточки,
  локальный helper с ON CONFLICT DO NOTHING).
- **F3:** `send_message_to_chat` + `attachments[]` + `task_id` → inline-кнопка «Обсудить задачу»
  (deep-link `task_<full_id>_comments` → TaskViewEdit вкладка Комментарии). Доставка через
  `telegram_message_queue`, консьюмер — bot-notify `drainTelegramMessageQueue` (чинит MCP-15).
- **F4:** входящие файлы в TG: `/attach` (reply/full_id), файл+caption→задача+attach,
  буфер `bot_attach_pending` (TTL 15 мин). full_id — всегда явно, списки задач в TG не показываем.
- **F5:** TWA — блок «📎 Файлы» в TaskViewEdit (GET-подгрузка при открытии, multipart-upload).
  Убран toggle «Зависимые задачи» (UI-only артефакт `metadata.dependent_tasks`, не `task_relations`).
- **F6:** входные файлы агенту — `get_task_context` + `include_attachments` (манифест + signed URL TTL 1ч,
  не base64; default false по CTX-02).
- **F7:** MIME — whitelist app-level (`lib/shared/attachments.ts`, НЕ CHECK в БД) + magic-bytes;
  лимиты ≤5 файлов, ≤2MB/файл (base64), ≤3MB суммарно.
- **F8:** duty poll — read-only MCP tool `get_task_comments` (обёртка над RPC `get_task_feed`).
  Realtime (`task-comments-<task_id>`) — перспектива (вариант B, не MVP).

### Последствия

- Хранение файлов едино: Storage + манифест; base64 живёт только в транзите (JSON MCP / outbox-очередь,
  GC telegram_message_queue 7 дней).
- Идемпотентность retry ops_terminal без дублей; файлы переживают GC execution.
- Две изолированные сущности: `documents` (Knowledge Base, RAG) и `task-attachments` (артефакты задач) — не смешиваются.

---

## ADR-2026-09-06: Комментарии — отдельная таблица `task_comments` (миг. 076)

**Статус:** принято · **Задача:** AGENT-08 · **Дизайн:** Figma 322-27840

### Контекст

Первоначальный дизайн (flow §22, Master §6.10) предполагал хранить комментарии
в `task_events` с `event_type='comment'` («отдельная таблица не нужна») —
MVP-упрощение до появления реальной фичи «Комментарии». При планировании
реализации выявлены блокеры:

1. **Retention-конфликт:** `gc_task_events` (миг. 073) удаляет `task_events`
   старше 30 дней пакетами **без фильтра по `event_type`** → комментарии
   (пользовательский контент) молча исчезали бы на 31-й день.
2. **Нарушение Worker Model:** `task_events` не имеет FK на `workers(id)`;
   автор жил бы только в jsonb `payload`.
3. **Security-дыра:** RLS-политика `task_events_insert_comment` (002) позволяла
   любому члену воркспейса вставлять `event_type='comment'` с произвольным
   `payload` (в т.ч. чужой `author_id`) напрямую в БД, минуя сервер.
4. **Семантика:** `task_events` — immutable-лог для Memory Consolidation;
   комментариям нужны edit/delete/replies (Phase 2).
5. Фактически `status_change`/`assignment` в `task_events` никем не пишутся
   (grep по кодовой базе); durable-хроника статусов — `task_column_history`.

### Решение

- **R1:** отдельная таблица `task_comments` (durable, FK на `workers(id)`,
  `author_name` — снимок). `task_events` остаётся как есть (`parse_rewrite`).
- **R2:** retention безлимитный; per-workspace настройка — позже.
- **R3:** Phase 1 = create + read; `deleted_at` в схеме, edit/delete — Phase 2.
- **R4:** MCP `add_task_comment` — отдельная задача.
- **R5:** фид = RPC `get_task_feed`: `task_comments` + `task_column_history`
  + `agent_events` (окно 7д). `task_events` в UI-фид не входит.
- **R6:** автор — только server-side (`getActiveWorkerInWorkspace`); клиентские
  `author_id`/`author_name` игнорируются. Прямых INSERT-политик RLS нет.
- **R7:** live — optimistic submit + server-side broadcast `comment_created`
  на `task-comments-<task_id>` (TWA без Supabase-JWT → `postgres_changes`
  недоставляем клиенту).
- **R8:** аватары/◆ — через Worker Model (`author_type` human/agent/system).

### Альтернативы (отклонены)

- **Оставить в `task_events` + carve-out в GC:** одна таблица с двумя
  retention-политиками — ловушка для будущих GC-рефакторов; JSONB-авторство.
- **Только RPC-merge в JS без новой таблицы:** не решает durability/авторство.

### Последствия

- Миграция 076 дропнула `task_events_insert_comment` (закрытие п.3).
- Route Handlers `GET/POST /api/tasks/:id/comments`; UI — `TaskCommentsPanel`.
- Обновлены: flow §22, Master §6.10/§6.10-бис/§9.

---

## ADR-2026-09-27 · Единая модель эмбеддингов `e5-large` + HNSW вместо IVFFlat

### Контекст

Аудит перед работами B+A выявил, что Doc RAG не работал никогда, и нашёл три
причины, каждая из которых молчаливая:

1. **Разные модели в одном корпусе.** `doc-process` индексировал чанки через
   `e5-large`, а `enrich-task` строил запрос через `bge-m3`. `match_doc_chunks`
   сравнивал векторы разных пространств: косинус бессмыслен. RPC отвечал 200 и
   возвращал шум — заметить можно было только по качеству выдачи в проде.
2. **Индекс `tasks.embedding` вырожден.** IVFFlat `lists=100` при ~50 строках.
3. **Драйвера очереди не было.** `doc-process` запускался только fire-and-forget
   `void fetch()` из Route Handler; `pending`-джоб висел вечно, т.к. разбирать его
   было некому.

Дополнительно: `trg_invalidate_task_embedding` обнуляет вектор при любой правке
title/description, а пересчёт жил только внутри F-03 (запуск один раз при
создании задачи). Итог — 2 эмбеддинга на 50 задач, а `match_tasks` исключает
саму задачу (`id != exclude_task_id`) и потому **не мог вернуть строку по
построению**. Калибровка `story_points` по аналогичным задачам (F03-05) не
работала ни разу.

### Решение

- **D1:** единая модель `e5-large` для всех корпусов (`tasks`,
  `workspace_doc_chunks`, LTM). Выбор владельца по результатам сравнения:
  e5-large давал лучшие и более стабильные результаты на наших данных.
- **D2:** асимметричные префиксы зафиксированы как контракт: `passage: ` при
  ЗАПИСИ вектора, `query: ` при ПОИСКЕ. Пересчёт вектора задачи живёт в
  `task-embed` (passage), запрос — в `enrich-task` (query).
- **D3:** `idx_tasks_embedding` пересобран в **HNSW** (m=16, ef_construction=64).
  Это отклонение от A-4 («IVFFlat, переход на HNSW при >5000 записей»): A-4
  писалась под другой объём, вырожденность наступила на ~50 строках. HNSW не
  требует переобучения при росте — снимается целый класс проблем с подбором
  `lists` при backfill. pgvector 0.8.0 HNSW поддерживает (проверено).
- **D4:** пересчёт эмбеддингов — периодический свип `task-embed`
  (`embedding IS NULL` → пересчитать), а не новый тип в `enrichment_queue` и не
  перезапуск F-03. `embedding IS NULL` уже готовый маркер «грязный», его
  выставляет триггер инвалидации; отдельная колонка не нужна. F-03 на задаче —
  полный вызов GPT-OSS-120B ради одного вектора, дорого.
- **D5:** два крона: `task-embed-sweep` `*/5 * * * *` (упирается в общий лимит
  NeuralDeep 60 RPM) и `doc-process-tick` `*/2 * * * *` (функция занимает до
  120 с; ежеминутный запуск гарантированно перекрывался бы, двойная обработка
  исключена атомарным захватом `UPDATE ... WHERE status='pending'`).
- **D6:** обрезка документа сверх лимита объявляется явно (`status='failed'`),
  а не молча. UI ничего нового не рисует — «Ошибка» уже поддержана.
- **D7:** `idx_doc_chunks_embedding` остаётся IVFFlat `lists=10`: при текущем
  объёме KB (≤20 файлов × 55 чанков) вырожденности нет.

### Альтернативы (отклонены)

- **Два корпуса, две модели (bge-m3 + e5-large):** не требует переэмбединга
  задач, но даёт два вызова на каждое обогащение и сохраняет расхождение
  моделей. Отклонено после того, как A1 вошёл в скоуп и переэмбеживание
  задач стало необходимым в любом случае — «не трогать» было уже нечего.
- **Новый тип `embedding_backfill` в `enrichment_queue`:** ALTER CHECK плюс
  второй тип в очереди без выгоды; очередь обслуживает LLM-обогащение, а не
  векторизацию.
- **Пересчёт из триггера:** `trg_invalidate_task_embedding` работает
  `BEFORE UPDATE` и не может вызвать внешний API.
- **Поднимать лимиты вместо явного отказа по размеру:** «тихая обрезка» была
  выбрана владельцем сознательно (UI не должен сбивать пользователя), поэтому
  лимит не расширяем, а делаем отказ явным.

### Последствия

- Миграция `130_repair_vector_search.sql` (применена): HNSW + два крона.
- Новые Edge Functions: `task-embed` (v2). `doc-process` v63, `enrich-task` v12.
- Бэкфилл выполнен: эмбеддингов 50/50. `match_tasks` на живых данных
  возвращает 5 строк со схожестью 0.84–0.90 (было 0).
- `get_task_context` теперь отдаёт `relevant_docs` за гейтом
  `doc_kb_config.enabled` и `data_sharing_level !== 'minimal'`.
- Новые тесты: `tests/supabase/edgeFunctionContracts.test.ts`,
  `tests/supabase/docKbContracts.test.ts` (30 тестов).


## ADR-2026-09-27 · Кеш оперативного контекста не возвращаем (SUM-01..05)

### Вопрос

Возвращаем ли кеш workspace-контекста после F03-16, или окончательно
прощаемся с ним как с классом.

### Решение

Кеш оперативного контекста **не возвращаем**. SUM-01 закрыта как мёртвая;
нужда в AI-интерпретации flow вынесена в новую SUM-06 с прямым запретом
пересчёта. SUM-02 и SUM-04 почищены от ссылок на несуществующее поле.
SUM-03/SUM-05 переблокированы на SUM-06. Снят висячий `@blocked_by:F03-12` —
он вёл к ОТМЕНЁННОЙ F03-12, то есть в пустоту.

### Обоснование

Разделены две вещи, которые мыслились вместе, — они дают разные ответы.

**Кеш сам по себе не был проблемой. Проблемой был LLM внутри.** F03-16 убрала
не кеширование, а `LLM как JSON-компрессор`: платная недетерминированная
трансформация данных, уже лежащих в БД. Это была правильная замена,
возвращать тут нечего.

**Кешировать саму SQL-функцию незачем.** `get_workspace_operational_context`
вызывается из двух мест — `parseAndPrepare.ts` (парсинг задачи) и
`buildOperationalContextBlock` в `enrich-task`. Оба — на пути AI-запроса,
десятки вызовов в день, не тысячи. Функция считает агрегаты по одной таблице.
Для такого объёма кеш не нужен.

**Главный аргумент против — инвалидация, а не производительность.** У задач
есть `trg_invalidate_task_embedding`, сбрасывающий вектор при изменении
заголовка. У оперативного контекста такого механизма нет и сделать его нечем:
он собирается из многих таблиц. Кеш протух бы молча, и «действие пользователя
не учло свежие данные» — это баг из класса, который три фазы подряд вычищали
(IVFFlat lists, `upsert` без `onConflict`, устаревший checksum): виден по
числу, а не по симптому.

### Когда пересмотреть

Кеш допустим, если выполняются ДВА условия:

1. Есть измерение частоты, а не ощущение. Порог — десятки вызовов в секунду на
   воркспейс, при котором расчёт агрегатов перестаёт быть дешёвым.
2. Есть механизм инвалидации, покрывающий все таблицы-источники. Без него кеш
   запрещён независимо от первого условия: он вводит два состояния
   (свежее/протухшее) там, где сейчас одно, и ничто не сообщает пользователю,
   что оно протухшее.

Правило: **кеш оперативного контекста появляется вместе с измерением, а не
вместе с идеей.**

### Смежное

`workspace_context_cache` в `supabase/migrations/001_init.sql:124` объявлен
в исторической схеме и удалён последующей миграцией — в живой БД колонки нет
(проверено `pg_attribute`). Это корректно: `001` хранит исходное состояние, а
не текущее. Упоминания в коде (`parseAndPrepare.ts`, `prompts.ts`,
`enrich-task`) — только комментарии, объясняющие замену.

---

## ADR-2026-09-30 · Содержание подзадачи живёт в `tasks.description`, векторы подзадач не строим

**Контекст.** SUB-01 сделал подзадачу строкой `tasks` с `parent_task_id` и
`subtask_index`. Встал вопрос, где хранить её текст и должен ли подзадача
участвовать в семантическом поиске.

**Решение.**

1. **Текст подзадачи — `tasks.description`; `title` — производная короткая
   метка.** Отдельное поле `subtask_description` отклонено.
2. **Подзадачи исключены из `task-embed`:** `.is('parent_task_id', null)`.
3. **Подпись в строке списка — колонка** (`taskColumnLabel`), а не
   вычисляемое состояние вроде «Просрочена».

**Почему не отдельное поле.** Решающий аргумент — инвалидация эмбеддингов.
`trg_invalidate_task_embedding` (миграция 130) обнуляет вектор при изменении
`title` или `description`. Про `subtask_description` триггер не знает, и правка
текста подзадачи **не сбрасывала бы вектор**: `match_tasks` продолжал бы
возвращать подзадачу по устаревшему смыслу, и расхождение выглядело бы как
работающая функция. Второй аргумент — все существующие read-path'ы уже читают
`description` (TG-карточка, `get_task_context`, `agent-runtime`); второе поле
превратило бы каждый забытый путь в молчаливую пустоту.

**Почему исключены из эмбеддингов.** `match_tasks` исключает только саму задачу
(`id != exclude_task_id`), но не её подзадачи. Векторизованная подзадача давала
бы два видимых дефекта:

- **ложные дубликаты** — новая задача находила бы чужую подзадачу как
  «похожее» (обратное направление к гарду миграции 139, закрывшему
  `enqueue_duplicate_check` для самих подзадач);
- **родитель, находящий сам себя** — при обогащении задачи её собственные
  подзадачи приходили как «похожие задачи», в том числе в fallback
  `get_task_subgraph` → `match_tasks` у `get_task_context`.

`assert_vector_index_health` при этом не задет: он проверяет `lists > строк`,
то есть патологию IVFFlat, а миграция 130 перевела `tasks` на HNSW, где
параметра `lists` не существует.

**Следствия.**

- Поиск по подзадачам — **отдельная** parent-scoped механика, а не побочный
  эффект `match_tasks`.
- Сохранение подзадачи пишет `description` и производный `title`
  (`slice(0, 500)`); показ — `description || title`.
- Карточка TG при равных `title`/`description` не печатает текст дважды —
  одинаково в `bot-notify/card.ts` и `lib/bot.ts`. Сравниваются сырые значения,
  до обрезки и экранирования.

---

## ADR-2026-12-11 · RISK-00: Risk Pulse заменяется очередью «Требует внимания» на обоих экранах

**Контекст.** Три карточки Risk Pulse (Люди / Процессы / Эскалации) живут в двух местах:
на Flow Board — из `metrics.risk` в скоупе активной доски (`src/app/flowboard/page.tsx`),
на «Столе» — из `board-counts` по всем доскам (`src/app/boards/page.tsx`). Тап открывает
`RiskPulseSheet` (люди/процессы) либо `OperatorQueueSheet` (эскалации). Прототип
`docs/design/onitask-widget-dark-v11.html` предлагает один виджет со счётчиком и одну
шторку очереди. Ревизия — 11 декабря 2026.

**Решение.**

1. **UI трёх карточек Risk Pulse удаляется с обоих экранов.** Источники истины остаются
   прежними — вьюхи `review_backlog`, `stuck_tasks`, `orphan_blockers`,
   `pending_escalations`, плюс перегрузка по F-01. Свои счётчики на клиенте не считать.
2. **Один компонент виджета и одна шторка очереди с параметром `scope`:**
   `workspace` на Flow Board, `all` на «Столе». То же касается поиска.
3. **Справочник видов пункта:** `question`, `decision`, `failed`, `unblocked`, `review`,
   `overload` и седьмой — «Ждёт агента» (ONIT-92).
4. **Действия:** повтор (есть), ответ агенту и передача человеку (ONIT-84), ревью через
   `ReviewDecisionBlock`, «Переназначить» и «Вернуть в работу» — отдельные задачи.
5. **Шторка — наш `BottomSheet`, не прототипная.** Высота берётся из `--sheet-max-h`
   (`min(85vh, viewportHeight − max(142px, safe-top))`), а не из `85dvh` прототипа:
   на невысоких экранах потолок меньше 85%. Второй уровень открывается в той же шторке
   с сохранением `scrollTop`. Возврат из действия — через `Telegram.WebApp.BackButton`;
   `keydown` Escape работает только в браузерном превью и в TWA не срабатывает.
6. **Дизайн-система приоритетна над прототипом.** Прототип писался без знания ДС:
   `--accent-ink` в нём `#0A0A0A` против нашего `#1a1200`, зелёный `#22C573` против
   `--color-signal-green: #4ADE80`, высота кнопок 44px против `h-10`, варианта `ghost`
   в `Button` нет. При реализации берутся наши значения; прототип не правится.
7. **Поиск (ONIT-105):** лексика — точный номер/UUID + `pg_trgm`/`ILIKE` + FTS `russian`,
   синхронно через Vercel-роут. Смысл — `e5-large` с префиксом `query: ` в Edge,
   отдельным запросом. Слияние через RRF на клиенте: лексика не ждёт эмбеддинг.

**Почему FTS, а не только trigram.** `ILIKE '%миграция%'` не находит «миграции», а
`similarity()` на таком расхождении даёт низкий балл. Для русскоязычных запросов это
самый частый случай, и без FTS он выглядит как неработающий поиск.

**Почему кеш эмбеддинга запроса обязателен.** Лимит NeuralDeep 60 RPM общий на
`enrich-task`, `task-embed`, `doc-process`, `doc-rag`. Поиск добавляется пятым
потребителем, поэтому кеш по хешу запроса, дебаунс и порог длины запроса — условия
приёмки, а не оптимизация.

**Почему `e5-large`, а не `bge-m3`.** Единая модель зафиксирована ADR-2026-09-27;
`tests/supabase/docKbContracts.test.ts` падает при появлении `bge-m3` в коде. Упоминание
`bge-m3` в описании ONIT-105 и в комментарии прототипа — ошибка, подлежащая правке.

**Следствия.**

- `RiskPulse.tsx`, `RiskPulseSheet.tsx` и блок `signals` в `FlowBoard` выводятся из
  эксплуатации после переезда очереди; `OperatorQueueSheet` остаётся источником текстов
  и логики повтора.
- Поиск по подзадачам не выполняется: векторов у подзадач нет (ADR-2026-09-30), поэтому
  и лексика ограничена корневыми задачами — выдача консистентна.
- Свежесозданная задача до ближайшего свипа `task-embed` семантикой не находится;
  лексика её находит.
- Локальная проверка эмбеддингов невозможна: локальный `NEURALDEEP_KEY` недействителен,
  работают только секреты Edge.

---

## ADR-2026-12-11 · ONIT-82: резолв `workspace_id` для очереди «Требует внимания»

**Контекст.** В описании ONIT-82 было записано «эндпоинт не принимает `workspace_id` из тела».
Сверка с продом показала обратное: Risk Pulse уже работает через `workspace_id` с проверкой
членства, нового резолвера активной доски не требуется.

**Факты (проверено по коду).**

1. **Flow Board.** `DataContext.loadBoardsData` шлёт `workspace_id` (+ `partial: true`) в
   `POST /api/workspaces/my-data`; сервер берёт членства из `workers`
   (`source_id = profileId`, `is_active = true`), чужой `workspace_id` → 404
   `workspace_not_found`, без параметра — `workspaceIds[0]`. Метрики приходят полем
   `metrics` (`risk` / `riskBreakdown`).
2. **«Стол».** `POST /api/workspaces/board-counts` не принимает `workspace_id` вообще и
   считает по всем активным воркспейсам пользователя — это уже готовый `scope=all`.
3. `POST /api/flow/metrics` повторяет ту же схему: явный `workspace_id` + проверка членства,
   иначе `getDefaultWorkspaceId(profileId)` (`last_active_workspace_id` → первое членство).
   Клиентская `getFlowMetrics()` (`src/lib/api/flow.ts`) нигде не вызывается — мёртвый путь,
   не трогаем.
4. Выбор доски дополнительно персистится `POST /api/workspaces/active-workspace` →
   `profiles.last_active_workspace_id`.

**Решение.**

1. `workspace_id` остаётся в теле запроса и не считается доверенным: членство проверяется по
   `workers`, чужое workspace → 403 `not_a_member`. Отдельный резолвер активной доски не
   вводится.
2. `scope=workspace` = `workspace_id` + проверка членства (поведение `my-data`);
   `scope=all` = все активные воркспейсы пользователя, параметр игнорируется (поведение
   `board-counts`).
3. Формулировка «не принимает `workspace_id` из тела» ошибочна — описание ONIT-82 поправлено
   (v8).

**Следствия.** ONIT-106/107 (действия очереди) опираются на ту же схему: `workspace_id` из тела
+ проверка членства; при `scope=all` workspace действия резолвится по конкретному пункту
очереди.

---

## ADR-2026-12-18 · Счётчики «Стола» считают только самостоятельные задачи (SUB-01/176)

**Контекст.** Подзадачи (строка `tasks` с `parent_task_id`) были исключены из вьюх
метрик (миграция 140: `attention_risk_pulse`, `review_backlog`, `stuck_tasks`,
`bottleneck_columns`), из колонок самой доски (`src/app/flowboard/page.tsx:177`)
и из очереди внимания (`src/app/api/attention/queue/route.ts:173`) — но НЕ из
агрегатов «Стола» (`POST /api/workspaces/board-counts`). Там считались все строки
`tasks`.

Факт на боевой БД (18.12.2026): задач 274, из них подзадач 141 (51 %). В доске ONIT
карточка показывала «В очереди 153» (46 родителей + 107 подзадач) и «Сделано 70»
(45 + 25), а колонки доски — 46 и 45. Тот же исполнитель считался «перегруженным»
по когнитивной нагрузке на карточке, но не по Risk Pulse.

**Решение (владелец, 18.12.2026).**

1. **Счётчики «Стола» = самостоятельные задачи** (`parent_task_id IS NULL`). Фильтр —
   и в SQL (`get_board_counts_bundle`, миграция 176), и в роуте (страховка, если
   БД вернёт подзадачу). Подзадачи — пункты работы внутри задачи, а не задачи.
2. **Когнитивную нагрузку наследует родитель** — подзадача не добавляет веса
   исполнителю отдельно (то же правило, что в `attention_risk_pulse`).
3. **Авто-закрытия родителя нет** (ADR-2026-09-30 сохраняется), и кнопку закрытия
   мы **не добавляем**. В блоке подзадач появляется только текстовая подсказка:
   «Все подзадачи выполнены — задачу можно закрыть» (родитель в backlog /
   in_progress). Кнопка означала бы новый путь записи — PATCH родителя из блока
   подзадач: история перемещений, `moved_to_column_at`, сохранение результата,
   TG-уведомления, пересчёт спринта, конфликт версий (`expected_version`).
   Закрыть родителя человек может и сам — переносом карточки.

**Почему так.**

- Счётчик должен отвечать на один вопрос. «Сделано» = сколько задач закрыто, а не
  сколько пунктов закрыто; иначе закрытие 5 пунктов внутри задачи выглядит как
  «сделано 5 задач».
- Правило «подзадачи не самостоятельные задачи» уже было зафиксировано в миграции
  140 — карточка «Стола» просто не получила тот же гард. Это расхождение правил,
  а не отдельное продуктовое решение.
- Подсказка, а не действие: колонка родителя — решение человека (ADR-2026-09-30),
  и новых путей записи мы не заводим.

**Где.**

| Место | Изменение |
|---|---|
| `supabase/migrations/176_board_counts_exclude_subtasks.sql` | `get_board_counts_bundle`: `AND t.parent_task_id IS NULL` в `task_rows` + `parent_task_id` в payload |
| `src/app/api/workspaces/board-counts/route.ts` | фильтр в запросе задач, гард в агрегации счётчиков и в когнитивной нагрузке |
| `src/lib/subtasks.ts` | `shouldSuggestCloseParent()` — правило показа подсказки (чистый модуль, чтобы тестировалось без UI) |
| `src/components/flowboard/SubtasksSection.tsx` | строка-подсказка «Все подзадачи выполнены — задачу можно закрыть» (без кнопки, без записи) |
| `tests/api/boardCounts.test.ts` (новый), `tests/api/workspaces/boardCounts.test.ts`, `tests/lib/subtasks.test.ts` | поведение: подзадачи не считаются в обоих путях, оба пути дают одинаковые числа, правило подсказки |

**Порядок выкатки: миграция 176 → потом код.** Новый роут ждёт `parent_task_id` в
payload бандла; старой функции его нет, и подзадачи вернулись бы в счётчики.

