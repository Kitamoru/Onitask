# onitask · MCP Contract (MVP для агентов)

**Версия:** 0.8.0  
**Дата:** август 2026  
**Статус:** Production-Ready · Implementation Target

> **Тип документа:** Операционное приложение к Master Spec. Канонический контракт для AI-агентов — REST и нативный MCP.  
> **Главные ссылки:**  
> [Architecture Master](onitask_Architecture_Master_.md) ≥ v0.13.5 · [AI Contract](onitask_ai_.md) · [Security](onitask_security_.md) ≥ v0.2.0  
> **Схема task_relations** — Master Spec §6.16 (A-12).  
> **Схема mcp_agent_keys** — Master Spec §6.19.

**Supersedes:** `onitask · MCP Contract v0.7.1` (июнь 2026)

> **Δ 2026-12-13 (малый пакет правок MCP — лимиты и протокол):**
> - **Согласование версии протокола** (§2.1): сервер читает заголовок
>   `MCP-Protocol-Version`; поддерживаются `2025-03-26` и `2025-06-18`,
>   без заголовка — `2025-03-26`; неподдерживаемая версия → **HTTP 400** со
>   списком поддерживаемых.
> - **Общий лимит запросов агента** (§2.4, §6): 240 запросов/мин на агента
>   (MCP и REST вместе), `429 request_rate_limit` + заголовок `Retry-After`.
> - **Лимит тела запроса** (§2.1, §6): 4 МБ → `413 payload_too_large`.
> - **Валидация аргументов по `inputSchema`** до домена: `400 invalid_params`
>   с перечнем проблемных аргументов.
> - Ответ инструмента — **компактный JSON** (без pretty-print).
>
> **Δ 2026-12-13 (средний пакет правок MCP):**
> - **`idempotency_key`** — новый опциональный аргумент инструментов записи (§4.11):
>   повтор с тем же ключом возвращает первый результат, а не применяет изменение
>   второй раз; тот же ключ с другими аргументами → `409 idempotency_key_conflict`.
> - **`fields`** в списках задач (`get_tasks_by_column`, `find_tasks`) — произвольные
>   поля вместо одного `description` (§4.1, §4.1b).
> - **Мутации возвращают актуальную задачу**: `update_task` и `move_task` отдают
>   `task` (снапшот) — отдельный `get_task_context` после мутации больше не нужен.
> - **Кэш проверки ключа** (§2.4): 45 с — окно отзыва ключа и смены `allowed_tools`.
>
> **Δ 2026-12-13:**
> - **Убраны** `create_subtask` и `complete_subtask` (см. §4.10): подзадачи заводит
>   и закрывает человек, агентская поверхность их больше не трогает.
> - Таблица инструментов (§3) синхронизирована с `tools/list`: добавлены
>   `get_task_comments`, `get_subtasks`, `add_comment` и весь блок `ops_*`.

> **Δ 2026-09-10 (FILE-01..08):**
> - `send_message_to_chat` — добавлены `attachments[]` (`{filename, content_base64, caption?}`,
>   ≤5 файлов, ≤2MB base64 на файл, ≤3MB суммарно, MIME-whitelist + magic-bytes)
>   и `task_id` (inline-кнопка «Обсудить задачу» → deep-link `task_<full_id>_comments`).
> - `ops_terminal` — добавлены `attachments[]` (файлы → Storage `task-attachments` + манифест
>   в metadata; идемпотентность retry по `execution_id`). bot-notify отправляет файлы после карточки (review+done).
> - `get_task_context` — добавлен `include_attachments` (default false): возвращает манифест + signed URL (TTL 1ч).
> - **Новый** read-only tool `get_task_comments` (фид «Комментарии» для duty poll, keyset-пагинация, обёртка над RPC `get_task_feed`).

---

## 0. Scope MVP (что в Scope / что нет)

### In scope (реализовать сейчас)

| # | Решение |
|---|---------|
| 1 | Нативный MCP 2026-07-28 (`POST /mcp`) + REST (`POST /api/agent/*`) |
| 2 | Один domain-слой (`lib/domain/agent/*`) под обоими транспортами |
| 3 | Auth: `mcp_agent_keys` — `workspace_id` резолвится из ключа |
| 4 | `agent_name` обязателен явно в каждом вызове |
| 5 | `move_task.version` обязателен |
| 6 | DFS cycle check **до** INSERT задачи |
| 7 | Rate limit create_task через Postgres (без Redis) |
| 8 | UI подключения агента: 2 шага, `allowed_tools: 'all'` |

### Out of scope (не делать в этом MVP)

| # | Решение | Причина |
|---|---------|---------|
| 1 | A2A / Agent Card | Отложено |
| 2 | `agent_registry` | Отложено |
| 3 | Redis rate limit | Postgres count достаточен |
| 4 | Обогащённый `handoff_task` (source_agent, context, expected_output…) | Нет DDL; проблему закрывает `handoff_chain` + alert |
| 5 | `delegation_loop` error type | Закрыто sql_anomalies / trigger |
| 6 | Alias `/api/mcp/*` | Pre-launch, внешних клиентов нет |
| 7 | Гранулярные профили `allowed_tools` в UI | Phase 1.1; поле DDL уже есть |

---

## 1. Цель

Дать AI-агентам полноценный интерфейс для автономной работы: читать, создавать, перемещать задачи, эскалировать проблемы и взаимодействовать с командой через Telegram.

---

## 2. Транспорт

**Два равноправных входа, один domain-слой** (`lib/domain/agent/*`).

### 2.1 Нативный MCP (основной для Cursor / Claude Code / Codex)

```
POST /mcp
```

MCP **2026-07-28**, Streamable HTTP, **stateless**. Тело — JSON-RPC 2.0.

| Header | Required | Values |
|--------|----------|--------|
| `Authorization` | yes | `Bearer <api_key>` |
| `MCP-Protocol-Version` | no | `2025-03-26` \| `2025-06-18` (см. ниже) |
| `Mcp-Method` | yes | `server/discover` \| `tools/list` \| `tools/call` |
| `Mcp-Name` | no | tool name (routing hint for `tools/call`) |

**Версия протокола (2026-12-13).** Сервер читает `MCP-Protocol-Version`:

| Заголовок | Поведение |
|---|---|
| отсутствует | используется версия по умолчанию `2025-03-26` (обратная совместимость) |
| `2025-03-26` / `2025-06-18` | версия согласуется: `initialize` отдаёт её, ответ помечается заголовком `MCP-Protocol-Version` |
| любая другая | **HTTP 400**, `error.data.supported` — список поддерживаемых версий |

Более новые ревизии спецификации (`2025-11-25`, `2026-07-28`) сервер пока не
заявляет: заявлять поддержку без реализации их требований было бы враньём
клиенту, поэтому такие версии отклоняются с `400`.

**Лимит тела запроса (2026-12-13).** Тело больше **4 МБ** (`MCP_MAX_BODY_BYTES`)
отклоняется с **HTTP 413** `payload_too_large` до разбора JSON. Потолок выбран
с запасом относительно вложений (`≤3 МБ` base64 суммарно, §4.6).

Методы:

| Method | Поведение |
|--------|-----------|
| `server/discover` | protocolVersions, capabilities, serverInfo |
| `tools/list` | каталог 9 tools + `ttlMs` / `cacheScope` |
| `tools/call` | `{ name, arguments }` → domain service |

**Формат ответа `tools/call` (2026-12-13).** `content[0].text` — **компактный**
JSON результата (без pretty-print: pretty-print дублировал те же данные в
`structuredContent` и раздувал ответ примерно на четверть). `structuredContent`
по-прежнему несёт тот же объект — типизированные клиенты читают его, остальные
парсят `text`.

**Валидация аргументов (2026-12-13).** Аргументы проверяются по объявленной
`inputSchema` инструмента **до** вызова домена: `400 invalid_params` с
`error.data.issues` (путь к аргументу + причина). Доменная валидация при этом
не заменяется — домен остаётся источником истины по правам и квотам.

### 2.2 REST-эквивалент

```
POST /api/agent/create_task
POST /api/agent/move_task
POST /api/agent/escalate_task
POST /api/agent/get_tasks_by_column
POST /api/agent/get_workspace_settings
POST /api/agent/send_message_to_chat
POST /api/agent/get_task_context
POST /api/agent/handoff_task
POST /api/agent/undo/:event_id
```

Тело — **плоский JSON**, без `jsonrpc`/`method` обёртки.  
Тот же domain-сервис → **идентичный результат в БД** при идентичном входе.

Транспортные лимиты у REST те же, что у MCP (§2.1): тело больше 4 МБ → **413**
`payload_too_large`; превышение лимита запросов агента → **429** с заголовком
`Retry-After`.

> **v0.8.0:** маршруты переехали с `/api/mcp/*` на `/api/agent/*`. Alias и deprecation **не вводятся** (pre-launch, 0 external clients).

### 2.3 Аутентификация и резолюция workspace

```
Authorization: Bearer <api_key>
```

```text
key_hash = sha256(api_key)
  → SELECT FROM mcp_agent_keys
      WHERE key_hash = $1 AND revoked_at IS NULL
  → workspace_id, allowed_tools, can_send_messages, max_tasks_per_minute
```

Сравнение — `timingSafeEqual` (A-2).

**v0.8.0:** `workspace_id` резолвится **из ключа**. Клиент **не обязан** передавать `workspace_id`.  
Если передал — сервер сверяет с резолвленным; несовпадение → `403 forbidden`.

### 2.4 Security Layer (6 проверок)

Каждый запрос до выполнения tool:

1. **timingSafeEqual** — ключ → строка `mcp_agent_keys` (A-2)  
2. **Tenant Isolation** — явный `workspace_id` (если есть) == резолвленный (A-7)  
3. **Agent Identity** — `agent_name` **обязателен** в каждом вызове; отсутствие → `400 invalid_params`  
   (сервер **не** подставляет дефолт — иначе разные агенты на одном ключе схлопнутся в одного worker)  
4. **Allowed Tools** — tool ∈ `mcp_agent_keys.allowed_tools` (default `'all'`)
5. **Origin** (2026-12-13) — заголовок `Origin` проверяется на каждом запросе:
   неизвестный Origin → `403 origin_not_allowed` (защита от DNS rebinding, требование
   спецификации MCP). Клиент без Origin (агентский рантайм, curl) проходит: доступ
   всё равно защищён Bearer-ключом. Список доверенных — `MCP_ALLOWED_ORIGINS`
   (через запятую) + прод-домен и `http://localhost:3000` по умолчанию.
6. **Общий лимит запросов агента** (2026-12-13) — не больше **240 запросов/мин**
   на агента (`MCP_MAX_REQUESTS_PER_MINUTE`), общий для MCP и REST: считаются
   строки журнала `agent_tool_usage` за минуту. Превышение → `429 request_rate_limit`
   с заголовком `Retry-After`. Раньше ограничен был только `create_task`
   (50/мин), а чтение и остальные инструменты шли без ограничения — зациклившийся
   агент мог забить доску и базу. При ошибке счётчика проверка **fail-open**:
   недоступность счётчика не роняет живые вызовы.

**Кэш проверки ключа (2026-12-13).** Результат проверки ключа кэшируется на
**45 секунд** (`lib/shared/agentKeyCache.ts`): за ключом в БД агент ходит не
каждый раз, а не чаще раза в TTL. Это осознанное **окно отзыва** — отзыв ключа,
смена `allowed_tools` и смена роли владельца замечаются не сразу. Срок действия
(`expires_at`) проверяется **всегда**, даже при попадании в кэш: кэш не
продлевает жизнь ключа. `last_used_at` тоже пишется не чаще раза в TTL.

```typescript
// lib/shared/mcpAuth.ts
async function resolveAgentKey(rawKey: string) {
  const keyHash = sha256(rawKey);

  const { data: key } = await supabase
    .from('mcp_agent_keys')
    .select('workspace_id, allowed_tools, can_send_messages, max_tasks_per_minute')
    .eq('key_hash', keyHash)
    .is('revoked_at', null)
    .single();

  if (!key) throw unauthorized(); // 401

  // last_used_at — только при промахе кэша (не чаще раза в TTL)
  await supabase
    .from('mcp_agent_keys')
    .update({ last_used_at: new Date().toISOString() })
    .eq('key_hash', keyHash);

  return key;
}

function isToolAllowed(
  toolName: string,
  allowedTools: 'all' | string[]
): boolean {
  if (allowedTools === 'all') return true;
  return allowedTools.includes(toolName);
}
// запрет → 403 tool_not_permitted
```

**Нет legacy-режима:** неизвестный ключ → `401`, не «все tools разрешены».

---

## 3. Доступные инструменты

| Tool | Описание | Квота | agent_events |
|------|----------|-------|--------------|
| `get_tasks_by_column` | Задачи по колонке (постранично) | Нет | ❌ pure read |
| `find_tasks` | Поиск задач доски | Нет | ❌ pure read |
| `get_workspace_settings` | Настройки workspace | Нет | ❌ pure read |
| `get_task_context` | Полный контекст задачи | Нет | ❌ pure read |
| `get_task_comments` | Лента комментариев задачи | Нет | ❌ pure read |
| `get_subtasks` | Подзадачи родителя (только чтение) | Нет | ❌ pure read |
| `get_agent_status` | Остаток квоты (оба счётчика) | Нет | ❌ pure read |
| `create_task` | Создать задачу | work | ✅ |
| `move_task` | Переместить задачу | work | ✅ |
| `escalate_task` | Эскалировать человеку | work | ✅ |
| `handoff_task` | Передать другому агенту | work | ✅ |
| `update_task` | Изменить поля задачи | board | ✅ |
| `delete_task` | Удалить задачу | board | ✅ |
| `add_relation` / `remove_relation` | Связи задач | board | ✅ |
| `add_comment` | Комментарий к задаче | Нет (бесплатно) | ✅ |
| `send_message_to_chat` | Сообщение в Telegram | Да (лёгкая) | ✅ |
| `ops_lease` / `ops_heartbeat` / `ops_terminal` / `ops_ack` / `ops_nack` | Рабочий цикл Arch 0.9 | `ops_terminal` — work | ✅ (terminal) |
| `undo` | Отменить своё действие | Нет | ✅ |

Набор, права и лимиты **одинаковы** для MCP и REST — отличается только envelope.

**Аннотации и схемы ответов (2026-12-13).** У каждого инструмента в `tools/list`
есть `annotations`: `readOnlyHint` (ничего не меняет), `destructiveHint`
(необратимо удаляет — `delete_task`, `undo`), `idempotentHint` (повтор безопасен —
`add_relation`, `remove_relation`, `escalate_task`, `ops_terminal`, `ops_ack`,
`ops_heartbeat`). Клиент по ним решает, спрашивать ли подтверждение у человека.

У 13 инструментов объявлен `outputSchema` (JSON Schema 2020-12) — форма успешного
ответа проверяема машинно. `structuredContent` соответствует объявленной схеме.
У `get_task_context`, `get_task_comments`, `ops_*` и `send_message_to_chat`
схемы нет: форма ответа не объявлена (`outputSchema` в MCP необязателен).

> **Убраны 2026-12-13: `create_subtask` и `complete_subtask`.** Подзадачи заводит
> и закрывает человек (`POST /api/tasks/:id/subtasks` → ревью). Агентские
> инструменты подзадач убраны с обоих транспортов: агенты заводили подпункты и
> забывали их закрывать, пока закрывали — теряли основную задачу. Чтение
> подзадач (`get_subtasks`) осталось.

`send_message_to_chat` при `quota_exceeded` на мутациях задач **остаётся доступным** (отдельный лёгкий лимит).

**Два счётчика квоты (миграция 160, с 2026-12-10).** `work` — работа агента
(`create_task`, `move_task`, `escalate_task`, `handoff_task`, `ops_terminal`);
`board` — дешёвые досковые операции (`update_task`, `delete_task`,
`add_relation`, `remove_relation`). Счётчики независимы: досковые операции
больше не съедают рабочий лимит. Лимиты: `workspace_settings.agent_quotas`
(per-agent override, раньше был мёртвым кодом) → `ai_mutations_per_day`
(work) и `board_ops_per_day` (board, по умолчанию 500). `get_agent_status`
возвращает оба счётчика и `resets_at`.

---

## 4. Сигнатуры и ответы

> Во всех запросах `workspace_id?: string` — **опционален** (резолвится из ключа).  
> `agent_name: string` — **обязателен** везде.

### 4.1 `get_tasks_by_column`

**Запрос:**

```typescript
{
  workspace_id?:           string;
  agent_name:              string;
  column:                  "backlog" | "in_progress" | "review" | "done";
  limit?:                  number;   // default 20, max 200
  assigned_to_me?:         boolean;
  sort_by_blocking_value?: boolean;  // только column='backlog'
  fields?:                 string[]; // доп. поля: description, priority, deadline,
                                        // tags, complexity, created_at, updated_at,
                                        // needs_human
  cursor?:                 string;   // next_cursor предыдущей страницы (непрозрачный)
}
```

**Ответ:**

```typescript
{
  success: true;
  tasks: TaskPreview[];
  total: number;          // задач в колонке всего, а не только на странице
  truncated: boolean;     // true → после страницы есть задачи, листать по next_cursor
  next_cursor: string | null;  // null, когда truncated = false
  // TaskPreview: id, title, column, assigned_to, reviewer_id,
  //              version, is_inbox, is_blocked, full_id, task_number
  // + blocking_value?: number  при sort_by_blocking_value=true
  // + запрошенные в fields: description, priority, deadline, tags,
  //   complexity, created_at, updated_at, needs_human
}
```

**`fields` (2026-12-13).** Списки задач отдавали только `description` —
остальные поля приходилось дочитывать отдельными вызовами. Теперь агент сам
запрашивает нужные: белый список колонок `tasks` (`description`, `priority`,
`deadline`, `tags`, `complexity`, `created_at`, `updated_at`,
`needs_human`). Неизвестное поле → `400 invalid_params`. Запрошенные поля
догружаются **одним запросом на страницу** (не N+1); `description` в
`get_tasks_by_column` остаётся на RPC-флаге `p_include_description` — лишнего
запроса нет.

**Smart Backlog:** `blocking_value` = число downstream задач, которые разблокирует completion (depth-1 `blocks`). Сортировка применяется ко ВСЕЙ колонке, а не к странице.

**Пагинация:** keyset-курсор по `(created_at, id)` (миграция 158, `agent_list_tasks_by_column`) — страницы не перемешиваются и не повторяются; `truncated` присутствует всегда, молчаливой обрезки нет.

### 4.1b `find_tasks`

Read-only, квота не списывается.

```typescript
{
  workspace_id?:     string;
  agent_name:        string;
  query:             string;   // «ONIT-42», номер или подстрока названия
  include_subtasks?: boolean;  // default false
  fields?:           string[]; // те же поля, что в get_tasks_by_column
  limit?:            number;   // default 20, max 200
  cursor?:           string;   // next_cursor предыдущей страницы
}
```

Ответ — тот же конверт, что у `get_tasks_by_column` (`tasks`, `total`, `truncated`, `next_cursor`); в `TaskPreview` добавляется `parent_task_id`.

Запрос вида `<префикс>-<число>` сверяется с префиксом доски: чужой префикс отклоняется (400 `invalid_params`), а не даёт молча пустой результат. Подзадачи по умолчанию скрыты — у них нет `task_number`.

`fields` работает так же, как в `get_tasks_by_column` (§4.1): белый список колонок `tasks`, неизвестное поле → `400 invalid_params`, догрузка — один запрос на страницу.

---

### 4.2 `get_workspace_settings`

**Запрос:** `{ workspace_id?, agent_name }`

**Ответ:**

```typescript
{
  success: true;
  settings: {
    enable_cognitive_budget:     boolean;
    story_points_config:         object;
    velocity_window_days:        number;
    flow_config:                 object;
    realtime_subscription_level: "own_tasks" | "all";
    workspace_context:           string | null;
    workspace_context_cache:     string | null;
    context_stale:               boolean;
    doc_kb_config:               object | null;
    agent_active_tasks:          TaskPreview[] | null;
    // in_progress/review, needs_human=false
  }
}
```

---

### 4.3 `create_task`

**Запрос:**

```typescript
{
  workspace_id?: string;
  agent_name:    string;
  title:         string;
  description?:  string;
  column?:       "backlog" | "in_progress" | "review";
  assignee?:     string;
  tags?:         string[];
  deadline?:     string;       // ISO 8601
  priority?:     "low" | "medium" | "high" | "critical";
  complexity?:   1 | 2 | 3;
  blocked_by?:   string;       // UUID блокера
}
```

**Правила:**

| Условие | Эффект |
|---------|--------|
| нет `column` | `column=backlog`, `is_inbox=true` |
| есть `column` | `is_inbox=false` |
| есть `blocked_by` | edge `blocks`, `is_blocked=true` на новой задаче |

**Rate limit:** max **50/min** per agent × workspace (rolling 60s).  
Источник: `mcp_agent_keys.max_tasks_per_minute` (default 50).  
Назначение (уточнено 2026-12-10): защита от агентского цикла, создающего задачи без остановки;
к лимитам внешней модели порог не привязан. Лимит считает только `create_task`
(инструмента `create_subtask` на поверхности больше нет).  
Превышение → `429 task_creation_rate_limit`.

**DFS cycle check:** **до** INSERT задачи и ребра.  
Цикл → `409 circular_dependency`, ничего не создаётся (не create-then-rollback).

**Серверное заполнение (F-04):**

```text
raw_input            = title + '\n' + description
clarity_score        = null
complexity           = params.complexity ?? inferComplexity(description)
enrichment_strategy  = 'standard'
cognitive_weight     = 1   // обновится F-03
```

**Ответ:**

```typescript
{
  success: true;
  task: {
    task_id:          string;
    task_number:      number;
    full_id:          string;     // e.g. ALPHA-48
    title:            string;
    column:           string;
    created_at:       string;
    version:          number;
    relation_created: boolean;
  }
}
```

---

### 4.4 `move_task`

**Запрос:**

```typescript
{
  workspace_id?: string;
  agent_name:    string;
  task_id:       string;
  target_column: "backlog" | "in_progress" | "review" | "done";
  version:       number;    // ОБЯЗАТЕЛЕН (v0.8.0 breaking)
  reason?:       string;
  claim?:        boolean;   // atomic assigned_to = agent
}
```

> **Breaking v0.8.0:** `version` обязателен. Нет поля → `400 invalid_params`.

**Эффекты:**

- атомарно: `column`, `is_inbox=false`, bump `version`
- `claim=true` + уже чужой assignee → `409 already_claimed`
- `target_column=done` → `trg_cascade_unblock` → `unblocked_ids[]`

**Ответ:**

```typescript
{
  success:       true;
  task_id:       string;
  new_column:    string;
  claimed:       boolean;
  version:       number;
  moved_at:      string;
  unblocked_ids: string[];
  task:          TaskSnapshot;   // актуальная задача после перемещения
}
```

**`task` (2026-12-13).** Мутация возвращает снапшот задачи — отдельный
`get_task_context` после перемещения больше не нужен. `full_id` считается
существующим RPC `task_full_id` (у подзадач — `PREFIX-N-SUB-i`).

---

### 4.4b `update_task`

**Запрос:**

```typescript
{
  workspace_id?: string;
  agent_name:    string;
  task_id:       string;
  version:       number;    // обязателен (optimistic locking)
  title?:        string;    // непустая строка, ≤500 символов
  description?:  string;    // нельзя очистить (null не принимается)
  priority?:     "low" | "medium" | "high" | "critical";
  deadline?:     string | null;   // ISO 8601; null — снять срок
  tags?:         string[];  // ≤50 тегов, по 1–100 символов
  complexity?:   1 | 2 | 3;
  assignee?:     string | null;   // source_id исполнителя; null — снять
}
```

Агент **не может** менять колонку (это `move_task`), снимать `needs_human` /
`escalation_reason` и назначать `reviewer_id` — это решения человека.

**Ответ:**

```typescript
{
  success:        true;
  task_id:        string;
  version:        number;   // новая версия
  updated_fields: string[];
  updated_at:     string;
  task:           TaskSnapshot;   // актуальная задача после изменения
}
```

**`TaskSnapshot`** (одинаково для `update_task` и `move_task`):

```typescript
{
  id:            string;
  full_id:       string | null;
  title:         string;
  column:        string;
  version:       number;
  priority:      string;
  deadline:      string | null;
  tags:          string[];
  complexity:    number | null;
  assigned_to:   string | null;
  reviewer_id:   string | null;
  is_inbox:      boolean;
  is_blocked:    boolean;
  needs_human:   boolean;
  updated_at:    string;
}
```

---

### 4.5 `escalate_task`

**Запрос:**

```typescript
{
  workspace_id?:     string;
  agent_name:        string;
  task_id:           string;
  reason:            "insufficient_context"
                   | "conflicting_requirements"
                   | "blocked_by"
                   | "out_of_scope";
  suggested_action?: string;
}
```

**Ответ:** `{ success: true, task_id }`  
Ставит `needs_human=true`. Агент MUST прекратить мутации задачи до разрешения.

---

### 4.6 `send_message_to_chat`

**Запрос:**

```typescript
{
  workspace_id?: string;
  agent_name:    string;
  chat_id:       number;
  text:          string;   // max 4096
  parse_mode?:   "HTML" | "MarkdownV2";
}
```

**Безопасность:**

- `chat_id` ∉ workspace → 403  
- `can_send_messages=false` → 403 `tool_not_permitted`  
- `sanitizeOutput(text, 'tg')`: whitelist `<b><i><u><s><code><pre>`; без `<a href>` и атрибутов  

**Ответ:** `{ success: true, message_id: number }`

---

### 4.7 `get_task_context`

**Запрос:** `{ workspace_id?, agent_name, task_id }`

**Ответ:**

```typescript
{
  success: true;
  task: {
    id, full_id, task_number, title, description,
    column, priority, assigned_to, reviewer_id,
    is_blocked, is_inbox, needs_human, escalation_reason,
    deadline, version, metadata, moved_to_column_at
  };
  column_history: Array<{
    from_column, to_column, moved_by, moved_at, metadata
  }>;
  agent_events: Array<{
    tool, agent_name, summary, metadata, created_at
  }>;  // last 20, DESC
  memory_summary:    string | null;
  workspace_context: string | null;
  relevant_docs: Array<{
    filename, section, content, similarity
  }> | null;
  subgraph: Array<{
    from_task_id, to_task_id,
    relation_type: "blocks" | "spawned_from" | "mentions",
    weight: number,   // 1.0 | 0.8 | 0.3
    depth: 1 | 2
  }> | null;
}
```

**Интерпретация subgraph:**

```text
from_task_id === task.id  →  эта задача блокирует to_task_id
to_task_id   === task.id  →  from_task_id блокирует эту задачу
```

Перед работой:

- orphan block (блокер в `done`, но `is_blocked`) → `escalate_task(reason='blocked_by')`
- при `move → done` downstream разблокируются автоматически

---

### 4.8 `handoff_task`

**Запрос:**

```typescript
{
  workspace_id?:   string;
  agent_name:      string;
  task_id:         string;
  target_agent:    string;
  handoff_notes:   string;   // required, max 1000
  move_to_column?: string;
}
```

> Обогащённые поля из внешнего Agentic Contract (**source_agent, context, expected_output…**) — **не приняты**.  
> Целевая проблема (круговые handoff) закрыта `handoff_chain` + `trg_handoff_chain_alert`.

**Ответ:**

```typescript
{
  success:       true;
  task_id:       string;
  handed_off_to: string;
  new_column:    string | null;
  version:       number;
}
```

**Семантика:**

| Operation | Meaning |
|-----------|---------|
| `handoff_task` | Плановая передача эстафеты |
| `escalate_task` | Агент застрял → human |

При `move_task → in_progress` target'ом — `handoff_to` / `handoff_notes` сбрасываются.

---

### 4.9 `undo`

**REST:** `POST /api/agent/undo/:event_id`  
**MCP:** `tools/call` name=`undo`, arguments включают `event_id`

**Запрос body:** `{ workspace_id?, agent_name }`

**Ответ:** `{ success: true, restored: boolean }`

**Ограничения:** окно **5 минут**; только события текущего `agent_name`.  
Post-MVP: compare-and-swap по version.

---

### 4.10 `create_subtask` / `complete_subtask` — убрано (2026-12-13)

Инструментов создания и закрытия подзадач на агентской поверхности больше нет:
`create_subtask` и `complete_subtask` удалены из `tools/list`, из диспатча
MCP-роута и из REST (`/api/agent/create_subtask`, `/api/agent/complete_subtask`).

**Почему.** Агент дробил задачу на подпункты и забывал их закрывать: пока
подзадачи висели открытыми, агент возвращался к подпунктам вместо основной
задачи. Практическая польза от агентских подзадач была ниже вреда — основная
задача терялась в собственных подпунктах.

**Что осталось:**
- `get_subtasks` — прочитать подзадачи родителя (read-only);
- человеческий путь: `POST /api/tasks/:id/subtasks` → ревью исполнителем
  (`submit_task` → `review_action`), триггер `merge_subtask_on_done`
  публикует результат в ленту родителя — он не затронут;
- `move_task` по подзадаче в `done` по-прежнему запрещён
  (409 `subtask_completion_required`), но теперь гвард означает «подзадачу
  закрывает её исполнитель-человек», а не «вызови complete_subtask».

### 4.11 `idempotency_key` — идемпотентность вызовов (2026-12-13)

Инструменты записи (`create_task`, `update_task`, `move_task`,
`escalate_task`, `handoff_task`, `add_relation`, `remove_relation`,
`add_comment`, `send_message_to_chat`, `delete_task`) принимают
опциональный `idempotency_key` (строка, ≤200 символов).

| Ситуация | Результат |
|----------|-----------|
| первый вызов с ключом | ключ занимается, мутация выполняется, результат сохраняется |
| повтор с тем же ключом и той же нагрузкой | сохранённый результат; мутация **не** выполняется |
| повтор с тем же ключом и другой нагрузкой | `409 idempotency_key_conflict` |
| вызов с этим ключом ещё выполняется | `409 idempotency_in_progress` |
| ошибка выполнения (выброс или бизнес-отказ) | ключ освобождается — его можно использовать снова |

**Окно идемпотентности — 24 часа** (`expires_at`), после него ключ свободен.
Ключ уникален в пределах (доска, агент, инструмент, ключ).

**Бизнес-ошибка не кэшируется.** Если инструмент вернул `isError: true`
(например, `version_conflict`), ключ освобождается: вызов можно повторить с
тем же ключом после устранения причины — это свежая операция, а не чужой
результат.

**Read-only инструменты ключ не принимают.** `idempotency_key` у
`find_tasks`/`get_task_context`/… → `400 invalid_params`: молча
проглоченный ключ хуже явного отказа, потому что клиент считал бы вызов
защищённым от повторов.

**Где хранится:** таблица `mcp_idempotency_keys` (миграция 171) — `request_hash`
(хеш канонического JSON аргументов без самого ключа), `status`
(`in_progress` | `completed`), `response` (сохранённый результат),
`expires_at`.

Аннотация `idempotentHint` у инструментов записи остаётся `false`: ключ
необязателен, и повтор без него по-прежнему меняет состояние.

---

## 5. Архитектурные гарантии

| Гарантия | Статус |
|----------|--------|
| Hot Path &lt; 2s (A-1) | ✅ |
| Optimistic locking + version (INV-09) | ✅ `move_task.version` required |
| Memento (`state_before` в agent_events) | ✅ |
| Auto-create agent worker (INV-04) | ✅ |
| Realtime после commit | ✅ |
| Atomic quota (A-3) | ✅ |
| Relational Context (A-12): blocked_by, cascade | ✅ |
| Allowed tools из `mcp_agent_keys` | ✅ |
| Rate limit create_task | ✅ Postgres count |
| DFS cycle **до** INSERT | ✅ |
| HTML sanitization Telegram | ✅ |
| Tenant isolation из ключа | ✅ |

---

## 6. Ошибки

| HTTP | `error.type` | Когда | Действие агента |
|------|--------------|-------|-----------------|
| 400 | `invalid_params` | Нет `agent_name` / `version` (move) / др. обязательных; аргументы не прошли `inputSchema` (§2.1) | Fix, no retry |
| 413 | `payload_too_large` | Тело запроса больше 4 МБ (§2.1) | Уменьшить запрос |
| 401 | `unauthorized` | Нет/неверный/отозванный ключ | Stop |
| 403 | `forbidden` | `workspace_id` ≠ key scope; чужой `chat_id` | Stop |
| 403 | `tool_not_permitted` | Tool ∉ allowed_tools | Stop; просить Admin |
| 404 | `task_not_found` | Нет task | Refresh list |
| 404 | `worker_not_found` | target_agent неизвестен | Refresh |
| 404 | `blocker_not_found` | `blocked_by` не найден | Убрать / исправить UUID |
| 409 | `version_conflict` | Параллельное изменение | Refetch + retry |
| 409 | `idempotency_key_conflict` | Тот же ключ, но другие аргументы | Взять новый ключ под новый запрос |
| 409 | `idempotency_in_progress` | Вызов с этим ключом ещё выполняется | Retry позже с тем же ключом |
| 409 | `subtask_completion_required` | `move_task` подзадачи в `done` | Не закрывать: подзадачу закрывает её исполнитель через ревью |
| 409 | `already_claimed` | claim, уже чужой | Другая задача |
| 409 | `circular_dependency` | cycle в blocks | Replan |
| 422 | `quota_exceeded` | AI quota | §7.4 fallback |
| 429 | `rate_limited` | Инфра (Supabase/TG) | Backoff + Retry-After |
| 429 | `task_creation_rate_limit` | >50 create/min | Wait 60s |
| 429 | `request_rate_limit` | >240 запросов/мин на агента (§2.4) | Wait 60s |
| 500 | `internal_error` | Сервер | 1 retry / 2s, stop |

**Envelope:**

```json
{
  "error": {
    "code": 409,
    "type": "circular_dependency",
    "message": "blocked_by creates a dependency cycle. Task cannot block itself transitively."
  }
}
```

MCP: **две формы ошибки** (спецификация MCP):

| Вид ошибки | Как отдаётся | Примеры |
|---|---|---|
| Ошибка доступа/конфигурации | JSON-RPC error `(-32000)`, `error.data` = envelope | `unauthorized`, `forbidden`, `agent_not_allowed`, `tool_not_permitted`, `invalid_params`, `origin_not_allowed` |
| Ошибка выполнения (бизнес-логика) | **результат с `isError: true`**, `content[0].text` = `<type>: <message>` | `task_not_found`, `task_forbidden`, `version_conflict`, `quota_exceeded`, `task_creation_rate_limit`, `subtask_*`, `internal_error` |

Клиент обязан обрабатывать **оба**: бизнес-ошибка — это не поломка транспорта, а
отказ инструмента, который модель может исправить и повторить вызов.
У результата с `isError` поля `structuredContent` нет намеренно: объявленная
`outputSchema` описывает успешный ответ.

**429 и `Retry-After` (2026-12-13).** Ошибка лимита — единственная, которая
уходит **HTTP-статусом 429** (а не 200 с `isError`): клиент обязан подождать и
повторить, а не считать это поломкой протокола. Заголовок `Retry-After` (в
секундах) прикладывается к **обоим** транспортам.

> **Breaking (2026-12-13):** раньше бизнес-ошибки приходили как JSON-RPC error.
> Рантайм агента должен читать `result.isError` и `result.content[0].text`.

Envelope (REST) — без изменений:
```json
{
  "error": {
    "code": 409,
    "type": "circular_dependency",
    "message": "blocked_by creates a dependency cycle. Task cannot block itself transitively."
  }
}
```

---

## 7. Рекомендации для агентов

### 7.1 Старт сессии

```text
get_workspace_settings
  → agent_active_tasks не пуст?
       да  → get_task_context(each)
       нет → get_tasks_by_column(backlog, sort_by_blocking_value=true)
  → выбрать unblocked → move_task(in_progress, claim=true, version)
  → get_task_context → work
```

### 7.2 Version

Перед мутацией — актуальный `version` из list/context/предыдущего ответа.  
Для `move_task` это **требование сервера**, не совет.

### 7.3 Retry при version_conflict

```typescript
const BACKOFF_MS = [0, 1000, 3000];

async function moveWithRetry(params: MoveParams, maxAttempts = 3) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await sleep(BACKOFF_MS[attempt]);
    const { tasks } = await get_tasks_by_column({ column: /* current */ });
    const current = tasks.find((t) => t.id === params.task_id);
    if (!current) return;
    const result = await move_task({ ...params, version: current.version });
    if (result.success) return result;
    if (result.error?.type !== "version_conflict") throw result.error;
  }
  await escalate_task({
    agent_name: params.agent_name,
    task_id: params.task_id,
    reason: "conflicting_requirements",
    suggested_action: "Не удалось переместить задачу после 3 попыток",
  });
}
```

### 7.4 quota_exceeded

1. `send_message_to_chat` (отдельный лимит)  
2. иначе `move_task` своих in_progress → backlog (`reason: quota_exhausted`)  
3. stop  

### 7.5 Прочее

- `workspace_id` можно не слать (резолв из ключа).  
- В `move_task` передавать `reason`.  
- Плановая передача → `handoff_task`; застревание → `escalate_task`.  
- Resume → всегда `get_task_context` (history, events, subgraph, memory).  
- `full_id` в summary/notes.  
- `complexity` и `blocked_by` — явно, когда известны.  
- После escalate — poll `agent_active_tasks` до `needs_human=false`, затем context.  
- Smart Backlog: `sort_by_blocking_value=true`, первая unblocked.  
- После `done` с `unblocked_ids.length > 0` — опционально notify chat.  
- `403 tool_not_permitted` — не retry; escalate с именем tool.  
- `429 task_creation_rate_limit` — sleep 60s, retry.
- Повторяемые мутации — с `idempotency_key` (§4.11): после таймаута повтор с
  тем же ключом безопасен и не создаёт дубль.
- `409 idempotency_key_conflict` — новый ключ; `409 idempotency_in_progress` —
  повторить позже с тем же ключом.

---

## 8. Примеры

### create_task с blocked_by

**Request:**

```json
{
  "agent_name": "cursor",
  "title": "Написать unit-тесты для OAuth",
  "column": "backlog",
  "priority": "medium",
  "complexity": 2,
  "blocked_by": "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11"
}
```

**Response:**

```json
{
  "success": true,
  "task": {
    "task_id": "b1ffcd00-1d2c-5fg9-cc7e-7ccace491b22",
    "task_number": 48,
    "full_id": "ALPHA-48",
    "title": "Написать unit-тесты для OAuth",
    "column": "backlog",
    "created_at": "2026-08-20T11:00:00Z",
    "version": 1,
    "relation_created": true
  }
}
```

### move_task (claim)

**Request:**

```json
{
  "agent_name": "cursor",
  "task_id": "b1ffcd00-1d2c-5fg9-cc7e-7ccace491b22",
  "target_column": "in_progress",
  "version": 1,
  "claim": true,
  "reason": "начинаю работу"
}
```

**Response:**

```json
{
  "success": true,
  "task_id": "b1ffcd00-1d2c-5fg9-cc7e-7ccace491b22",
  "new_column": "in_progress",
  "claimed": true,
  "version": 2,
  "moved_at": "2026-08-20T11:05:00Z",
  "unblocked_ids": []
}
```

### Ошибки

**нет version:**

```json
{
  "error": {
    "code": 400,
    "type": "invalid_params",
    "message": "version is required for move_task."
  }
}
```

**circular_dependency:**

```json
{
  "error": {
    "code": 409,
    "type": "circular_dependency",
    "message": "blocked_by creates a dependency cycle. Task cannot block itself transitively."
  }
}
```

**tool_not_permitted:**

```json
{
  "error": {
    "code": 403,
    "type": "tool_not_permitted",
    "message": "Tool 'send_message_to_chat' is not in allowed_tools for this API key."
  }
}
```

**task_creation_rate_limit:**

```json
{
  "error": {
    "code": 429,
    "type": "task_creation_rate_limit",
    "message": "Rate limit exceeded: max 50 tasks/min per agent. Retry after 60s."
  }
}
```

**version_conflict:**

```json
{
  "error": {
    "code": 409,
    "type": "version_conflict",
    "message": "Task was modified by another client. Refetch and retry."
  }
}
```

---

## 9. MCP tools/list (каталог для адаптера)

Сервер MUST отдавать tools с JSON Schema 2020-12 inputSchema. Минимальный набор имён:

```text
get_workspace_settings
get_tasks_by_column
get_task_context
create_task
move_task
handoff_task
escalate_task
send_message_to_chat
undo
```

`tools/list` response SHOULD включать:

```json
{
  "resultType": "complete",
  "tools": [ /* ... */ ],
  "ttlMs": 60000,
  "cacheScope": "private"
}
```

`tools/call` → domain → structured result + `structuredContent`; ошибки выполнения —
результат с `isError: true`, ошибки доступа — JSON-RPC error + `data` = domain error envelope (см. §6).

---

## 10. Implementation map (Vercel + Supabase)

```text
app/
  api/
    agent/
      create_task/route.ts
      move_task/route.ts
      ...
    mcp/route.ts                 # POST /mcp
lib/
  domain/agent/
    createTask.ts
    moveTask.ts
    ...
  shared/
    mcpAuth.ts                   # resolveAgentKey, isToolAllowed
    errors.ts
supabase/
  migrations/
    ..._mcp_agent_keys.sql       # Master §6.19
```

**Auth path (оба транспорта):**

```text
Bearer key
  → sha256 → mcp_agent_keys (revoked_at IS NULL)
  → workspace_id + permissions
  → assert agent_name present
  → assert tool allowed
  → domain service
```

**Rate limit (без Redis):**

```sql
SELECT count(*) FROM agent_events
WHERE workspace_id = $1
  AND agent_name = $2
  AND tool = 'create_task'
  AND created_at > now() - interval '60 seconds';
```

---

## 11. Зависимости деплоя

| Зависимость | Минимум |
|-------------|---------|
| Master Spec | ≥ **0.13.5** (`mcp_agent_keys` §6.19) |
| Security | ≥ **0.2.0** |
| Миграция | `CREATE TABLE mcp_agent_keys` + `DROP COLUMN workspace_settings.mcp_api_keys` |

Не деплоить contract v0.8.0 раньше миграции Master 0.13.5.

---

## Changelog

**Δ 2026-12-13 (малый пакет правок MCP — лимиты и протокол):**

- §2.1: **согласование версии протокола** — заголовок `MCP-Protocol-Version`,
  поддержка `2025-03-26` и `2025-06-18`, `400` на неподдерживаемую версию;
- §2.1: **лимит тела запроса** 4 МБ → `413 payload_too_large`;
- §2.1: **компактный JSON** в ответе инструмента (без pretty-print);
- §2.1: **валидация аргументов по `inputSchema`** до домена → `400 invalid_params`;
- §2.4: **6-я проверка** — общий лимит запросов агента (240/мин, MCP + REST);
- §6: `429 request_rate_limit` + заголовок `Retry-After` на обоих транспортах.

**Δ 2026-12-13 (быстрый пакет правок MCP):**

- §2.4: **5-я проверка — Origin** (DNS rebinding), `403 origin_not_allowed`;
- §3: у всех инструментов `annotations` (`readOnlyHint`/`destructiveHint`/`idempotentHint`),
  у 13 — `outputSchema`;
- §6: **breaking** — бизнес-ошибки теперь результат с `isError: true`, а не JSON-RPC error;
- журнал `agent_tool_usage` получил `duration_ms` (миграция 170) — видно, сколько занял вызов;
- `create_subtask`/`complete_subtask` убраны с агентской поверхности (см. §4.10).

**Δ 2026-12-13 (средний пакет правок MCP):**

- §2.4: кэш проверки ключа 45 с — окно отзыва (срок `expires_at` проверяется всегда);
- §4.1, §4.1b: `fields` — произвольные поля в списках задач (белый список колонок `tasks`);
- §4.4, §4.4b: `update_task` и `move_task` возвращают `task` — снапшот задачи;
- §4.11: `idempotency_key` для инструментов записи (окно 24 ч, конфликт аргументов → 409);
- миграция 171 — таблица `mcp_idempotency_keys`.

**v0.8.0 — август 2026**

*Нативный MCP + auth-модель mcp_agent_keys:*

- §2: MCP 2026-07-28 Streamable HTTP (`POST /mcp`) + REST `/api/agent/*` (без alias `/api/mcp/*`)
- §2.3–2.4: `workspace_id` из ключа; 4-й check — обязательный `agent_name`; backing store = `mcp_agent_keys`
- §4: `workspace_id?` опционален; `move_task.version` **required** (breaking, pre-launch OK)
- §4 create_task: DFS **до** INSERT
- §4 handoff: enriched fields из внешнего Agentic Contract **отклонены**
- §5–7: sync под новую auth-модель и обязательный version
- §8: примеры move_task + invalid_params(version)
- §9–11: MCP catalog, implementation map, deploy deps

**v0.7.1 / v0.7.0 / v0.6.0 / v0.5.0** — см. историю; семантика tools сохранена, изменились transport и auth store.

---

*onitask · MCP Contract · v0.8.0 · август 2026*  
*Implementation target for coding agents · Vercel + Supabase*
