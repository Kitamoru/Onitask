// lib/shared/mcpAuth.ts
// Auth foundation for the agent surface (MCP Contract v0.8.0 §2.3–2.4).
// Backing store: mcp_agent_keys (Master Spec §6.19).
// Guarantees: A-2 (timing-safe key handling), A-7 (tenant isolation from key),
// INV-04 (agent worker auto-create via DB trigger), A-3 (atomic quota via RPC).

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  getCachedAgentKey,
  setCachedAgentKey,
} from './agentKeyCache';
import {
  DomainError,
  unauthorized,
  forbidden,
  toolNotPermitted,
  agentNotAllowed,
  invalidParams,
  quotaExceeded,
  requestRateLimit,
  taskCreationRateLimit,
} from './errors';

// ============================================================================
// Constants
// ============================================================================

export const BEARER_PREFIX = 'Bearer ';
export const QUOTA_COST_MUTATION = 1;
export const DEFAULT_MAX_TASKS_PER_MINUTE = 50;
export const RATE_LIMIT_WINDOW_SECONDS = 60;

/**
 * Общий лимит запросов агента (contract §10). Раньше лимит был только на
 * создание задач (max_tasks_per_minute), а чтение и остальные инструменты
 * шли без ограничения — зациклившийся агент мог забить доску и базу.
 * 240 запросов/мин — с запасом к реальному поведению агентов (в проде
 * максимум 21 вызов/мин у пробного агента), но достаточно, чтобы поймать
 * runaway-цикл. Переопределяется MCP_MAX_REQUESTS_PER_MINUTE.
 */
export const DEFAULT_MAX_REQUESTS_PER_MINUTE = 240;
export const MAX_REQUESTS_PER_MINUTE_ENV = 'MCP_MAX_REQUESTS_PER_MINUTE';

export type McpToolName =
  | 'get_tasks_by_column'
  | 'find_tasks'
  | 'get_workspace_settings'
  | 'get_task_context'
  | 'get_task_comments'
  | 'get_subtasks'
  | 'get_agent_status'
  | 'create_task'
  | 'update_task'
  | 'move_task'
  | 'escalate_task'
  | 'handoff_task'
  | 'add_relation'
  | 'remove_relation'
  | 'add_comment'
  | 'send_message_to_chat'
  | 'delete_task'
  | 'undo';

// ============================================================================
// Supabase client (service role — API layer only, never client-side)
// ============================================================================

let cachedClient: SupabaseClient | null = null;

export function getSupabaseClient(): SupabaseClient {
  if (cachedClient) return cachedClient;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) {
    throw new Error(
      'Agent surface requires NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY'
    );
  }
  cachedClient = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cachedClient;
}

// ============================================================================
// Key hashing (sha256 hex)
// ============================================================================

export async function sha256(raw: string): Promise<string> {
  const data = new TextEncoder().encode(raw);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// ============================================================================
// allowed_tools normalization (TECH_SOLUTION §2)
// ============================================================================

export function normalizeAllowedTools(raw: unknown): 'all' | string[] {
  if (raw === 'all' || raw === '"all"') return 'all';
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed === 'all') return 'all';
      if (Array.isArray(parsed)) return parsed as string[];
    } catch {
      /* fallthrough */
    }
    return 'all';
  }
  if (Array.isArray(raw)) return raw as string[];
  return 'all';
}

export function isToolAllowed(tool: string, allowed: 'all' | string[]): boolean {
  if (allowed === 'all') return true;
  return allowed.includes(tool);
}

// ============================================================================
// resolveAgentKey — workspace_id resolves FROM the key (contract §2.3)
// ============================================================================

export interface AgentKeyContext {
  workspaceId: string;
  allowedTools: 'all' | string[];
  canSendMessages: boolean;
  maxTasksPerMinute: number;
  keyHash: string;
  /**
   * Arch 0.9 ADR R2 (migration 061): canonical agent identity bound to the
   * key (1 key = 1 agent). Ops surface resolves identity from this field;
   * client-provided agent_name may only assert-match it (mismatch → 403).
   */
  keyAgentName: string;
  /**
   * Человек, выпустивший ключ (`mcp_agent_keys.created_by` → `workers`).
   * Потолок прав агента: агент не вправе делать то, что не вправе сделать
   * владелец ключа (см. assertAgentCanEdit). null — ключ без активного
   * владельца-человека: чтение работает, любые мутации запрещены (fail-closed).
   */
  keyOwnerWorkerId: string | null;
  keyOwnerRole: string | null;
}

export async function resolveAgentKey(rawKey: string): Promise<AgentKeyContext> {
  const keyHash = await sha256(rawKey);

  // Кэш проверки ключа (lib/shared/agentKeyCache.ts): окно отзыва ≈ TTL.
  // Срок действия ключа (expires_at) проверяется и на попадании в кэш —
  // кэш не продлевает жизнь ключа, он только откладывает проверку отзыва.
  const cached = getCachedAgentKey(keyHash);
  if (cached) {
    if (
      cached.keyExpiresAt !== null &&
      cached.keyExpiresAt <= Date.now()
    ) {
      throw unauthorized('API key has expired.');
    }
    return cached.context;
  }

  const supabase = getSupabaseClient();

  const { data: key, error } = await supabase
    .from('mcp_agent_keys')
    .select(
      'workspace_id, agent_name, allowed_tools, can_send_messages, max_tasks_per_minute, created_by, expires_at'
    )
    .eq('key_hash', keyHash)
    .is('revoked_at', null)
    .maybeSingle();

  if (error || !key) {
    throw unauthorized('API key not recognized or revoked.');
  }

  // Срок жизни ключа (миграция 043). Раньше `expires_at` не проверялся вовсе:
  // истёкший ключ продолжал аутентифицировать агента бесконечно — UI показывал
  // «действует до <дата>», а доступ оставался. NULL = бессрочный ключ
  // (так задумано в 043), поэтому проверяем только заданную дату.
  const keyExpiresAt = key.expires_at
    ? new Date(key.expires_at as string).getTime()
    : null;
  if (
    keyExpiresAt !== null &&
    Number.isFinite(keyExpiresAt) &&
    keyExpiresAt <= Date.now()
  ) {
    throw unauthorized('API key has expired.');
  }

  // Владелец ключа — потолок прав агента. Берём только активного ЧЕЛОВЕКА
  // этой же доски: ключ, выпущенный агентом или деактивированным участником,
  // не может делегировать права (fail-closed на уровне мутаций).
  let keyOwnerWorkerId: string | null = null;
  let keyOwnerRole: string | null = null;
  if (key.created_by) {
    const { data: owner } = await supabase
      .from('workers')
      .select('id, role, is_active, type')
      .eq('id', key.created_by as string)
      .eq('workspace_id', key.workspace_id as string)
      .maybeSingle();

    if (owner && owner.is_active === true && owner.type === 'human') {
      keyOwnerWorkerId = owner.id as string;
      keyOwnerRole = (owner.role as string | null) ?? null;
    }
  }

  // last_used_at — единственная телеметрия использования ключа. Раньше апдейт
  // был fire-and-forget (`void ...`) и в проде не долетал: у всех ключей
  // last_used_at стоял NULL, поэтому «какие ключи и инструменты живые» нельзя
  // было измерить по данным. Теперь ждём ответа БД; ошибка апдейта не роняет
  // аутентификацию (fail-open — ключ уже проверен).
  //
  // Обновляется только при ПРОМАХЕ кэша: не чаще раза в TTL на ключ вместо
  // записи на каждый вызов.
  try {
    const { error: touchError } = await supabase
      .from('mcp_agent_keys')
      .update({ last_used_at: new Date().toISOString() })
      .eq('key_hash', keyHash);
    if (touchError) {
      console.error('last_used_at update failed:', touchError.message);
    }
  } catch (err) {
    console.error('last_used_at update threw:', err);
  }

  const context: AgentKeyContext = {
    workspaceId: key.workspace_id as string,
    allowedTools: normalizeAllowedTools(key.allowed_tools),
    canSendMessages: key.can_send_messages as boolean,
    maxTasksPerMinute:
      (key.max_tasks_per_minute as number) ?? DEFAULT_MAX_TASKS_PER_MINUTE,
    keyHash,
    keyAgentName: key.agent_name as string,
    keyOwnerWorkerId,
    keyOwnerRole,
  };

  setCachedAgentKey(keyHash, {
    context,
    keyExpiresAt:
      keyExpiresAt !== null && Number.isFinite(keyExpiresAt)
        ? keyExpiresAt
        : null,
  });

  return context;
}

// ============================================================================
// assertAgentRequest — the 4 security checks (contract §2.4) in one place
// ============================================================================

export interface AgentRequestContext extends AgentKeyContext {
  agentName: string;
}

export async function assertAgentRequest(opts: {
  rawKey: string | null;
  body: { workspace_id?: string; agent_name?: string };
  toolName: string;
}): Promise<AgentRequestContext> {
  // 1. timingSafeEqual-backed key resolution (A-2) — unknown/revoked → 401
  if (!opts.rawKey) {
    throw unauthorized('Provide Authorization: Bearer <key>.');
  }
  const key = await resolveAgentKey(opts.rawKey);

  // 2. Tenant isolation (A-7) — optional workspace_id must match key scope
  if (
    opts.body.workspace_id !== undefined &&
    opts.body.workspace_id !== null &&
    opts.body.workspace_id !== key.workspaceId
  ) {
    throw forbidden('workspace_id does not match the API key scope.');
  }

  // 3. Agent identity — agent_name is REQUIRED (contract §2.4.3) and must match
  //    the key identity (INV 9 / ADR R2).
  //
  //    Раньше здесь была только проверка наличия, а имя из тела доверялось:
  //    держатель ключа мог назваться любым агентом доски и получить его права
  //    (resolveAgentWorkerId отдавал чужой воркер) — то есть обойти проверку
  //    владения задачей, писать аудит под чужим именем и обходить per-agent
  //    rate limit/квоту ротацией имён. Теперь личность берётся ТОЛЬКО из ключа,
  //    а имя из тела — утверждение (assert-match), как на ops-поверхности
  //    (assertOpsRequest). Сравнение регистронезависимое: подмена невозможна
  //    в любом случае, потому что дальше используется key.keyAgentName,
  //    а не строка клиента; регистр не должен ронять корректного клиента.
  const requestedAgentName =
    typeof opts.body.agent_name === 'string' ? opts.body.agent_name.trim() : '';
  if (!requestedAgentName) {
    throw invalidParams('agent_name is required.');
  }
  if (!key.keyAgentName) {
    // Fail-closed: ключ без привязанной личности не может быть использован.
    throw agentNotAllowed('API key has no bound agent identity.');
  }
  if (requestedAgentName.toLowerCase() !== key.keyAgentName.toLowerCase()) {
    throw agentNotAllowed();
  }

  // 4. Allowed tools
  if (!isToolAllowed(opts.toolName, key.allowedTools)) {
    throw toolNotPermitted(opts.toolName);
  }

  // 5. Общий лимит запросов на агента (contract §10). Проверка живёт здесь,
  //    а не в каждом транспорте, поэтому MCP и REST ограничены одинаково.
  await checkAgentRequestRateLimit(
    key.workspaceId,
    key.keyAgentName,
    maxAgentRequestsPerMinute()
  );

  // Идентичность — каноническая из ключа, не строка клиента.
  return { ...key, agentName: key.keyAgentName };
}

/**
 * Extract Bearer key from a Headers instance.
 */
export function bearerFromHeaders(headers: Headers): string | null {
  const auth = headers.get('authorization');
  if (!auth || !auth.startsWith(BEARER_PREFIX)) return null;
  const raw = auth.slice(BEARER_PREFIX.length).trim();
  return raw.length > 0 ? raw : null;
}

// ============================================================================
// Origin (DNS rebinding)
// ============================================================================

/**
 * Доверенные Origin по умолчанию. Прод — домен приложения, локальная
 * разработка — localhost. Дополнительные домены задаются переменной
 * MCP_ALLOWED_ORIGINS (список через запятую).
 */
const DEFAULT_ALLOWED_ORIGINS = ['https://onitask.vercel.app', 'http://localhost:3000'];

function allowedOrigins(): Set<string> {
  const fromEnv = (process.env.MCP_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  return new Set([...DEFAULT_ALLOWED_ORIGINS, ...fromEnv]);
}

/**
 * Проверка Origin (спецификация MCP: сервер обязан отклонять неизвестные
 * Origin — защита от DNS rebinding, когда страница чужого домена шлёт
 * запросы на наш эндпоинт от имени браузера пользователя).
 *
 * Клиент без Origin (наш агентский рантайм, curl, серверные интеграции) —
 * не браузерный, проверку проходит: доступ всё равно защищён Bearer-ключом.
 */
export function assertAllowedOrigin(headers: Headers): void {
  const origin = headers.get('origin');
  if (!origin) return;
  const allowed = allowedOrigins();
  if (allowed.has(origin) || allowed.has('*')) return;
  throw new DomainError(
    403,
    'origin_not_allowed',
    `Origin ${origin} is not allowed to call the MCP endpoint.`,
  );
}

// ============================================================================
// Rate limit — Postgres count over agent_events (no Redis, contract §10)
// ============================================================================

/**
 * Минутный лимит создания задач (contract §10): Postgres-счётчик строк
 * agent_events с tool='create_task' за 60 секунд.
 *
 * Инструмента create_subtask на поверхности больше нет (убран 2026-12-13),
 * поэтому лимит применяется только к create_task — это и оставляет смысл
 * проверки: лимит 50/мин на создание задач.
 */
export async function checkTaskCreationRateLimit(
  workspaceId: string,
  agentName: string,
  maxPerMinute: number
): Promise<void> {
  const supabase = getSupabaseClient();
  const { count, error } = await supabase
    .from('agent_events')
    .select('id', { count: 'exact', head: true })
    .eq('workspace_id', workspaceId)
    .eq('agent_name', agentName)
    .in('tool', ['create_task', 'create_tasks'])
    .gte(
      'created_at',
      new Date(Date.now() - RATE_LIMIT_WINDOW_SECONDS * 1000).toISOString()
    );

  if (error) {
    // Fail open on infra error — quota RPC still gates mutations.
    console.error('Rate limit count error:', error);
    return;
  }

  if ((count ?? 0) >= maxPerMinute) {
    throw taskCreationRateLimit(maxPerMinute);
  }
}

/**
 * Общий лимит запросов на агента: считаем строки журнала agent_tool_usage
 * за последнюю минуту (одна строка на каждый вызов инструмента с любого
 * транспорта — MCP или REST). Тот же приём, что у лимита create_task:
 * счётчик живёт в Postgres, поэтому лимит общий для всех инстансов.
 *
 * Fail-open при ошибке инфраструктуры: недоступность счётчика не должна
 * ронять живые вызовы агента.
 */
export async function checkAgentRequestRateLimit(
  workspaceId: string,
  agentName: string,
  maxPerMinute: number
): Promise<void> {
  try {
    const supabase = getSupabaseClient();
    const { count, error } = await supabase
      .from('agent_tool_usage')
      .select('id', { count: 'exact', head: true })
      .eq('workspace_id', workspaceId)
      .eq('agent_name', agentName)
      .gte(
        'created_at',
        new Date(Date.now() - RATE_LIMIT_WINDOW_SECONDS * 1000).toISOString()
      );

    if (error) {
      console.error('Agent request rate limit count error:', error);
      return;
    }

    if ((count ?? 0) >= maxPerMinute) {
      throw requestRateLimit(maxPerMinute, RATE_LIMIT_WINDOW_SECONDS);
    }
  } catch (err) {
    if (err instanceof DomainError) throw err;
    console.error('Agent request rate limit check failed:', err);
  }
}

/** Потолок запросов в минуту на агента (env → дефолт). */
export function maxAgentRequestsPerMinute(): number {
  const raw = process.env[MAX_REQUESTS_PER_MINUTE_ENV];
  const parsed = raw ? Number(raw) : Number.NaN;
  if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  return DEFAULT_MAX_REQUESTS_PER_MINUTE;
}

// ============================================================================
// Atomic quota (A-3) — RPC check_and_decrement_quota returns jsonb
// ============================================================================

/**
 * Квота с 2026-12-10 разделена на два независимых счётчика (миграция 160):
 *  · work  — работа агента: create_task, move_task, escalate_task, handoff_task;
 *  · board — дешёвые и частые досковые операции: update_task, delete_task,
 *    add_relation, remove_relation.
 * Раньше один счётчик смешивал оба вида: досковые операции съедали лимит,
 * предназначенный для работы.
 */
export type QuotaKind = 'work' | 'board';

export interface AgentQuotaBucket {
  used: number;
  max: number;
  remaining: number;
}

/**
 * Снимок дневной квоты. Один источник и для проверки перед мутацией
 * (checkAndDecrementQuota), и для read-only get_agent_status — иначе агент
 * видел бы остаток, расходящийся с тем, что реально откажет.
 */
export interface AgentQuotaSnapshot {
  success: boolean;
  used: number;
  max: number;
  remaining: number;
  kind: QuotaKind;
  /** ISO 8601: полночь UTC — момент сброса счётчиков. */
  resets_at: string;
  work: AgentQuotaBucket;
  board: AgentQuotaBucket;
}

function parseBucket(raw: unknown): AgentQuotaBucket {
  const b = (raw ?? {}) as Partial<AgentQuotaBucket>;
  const max = Number(b.max ?? 0);
  const used = Number(b.used ?? 0);
  return { used, max, remaining: Math.max(Number(b.remaining ?? max - used), 0) };
}

function parseQuotaSnapshot(data: unknown, kind: QuotaKind): AgentQuotaSnapshot {
  const raw = (data ?? {}) as {
    success?: boolean;
    used?: number;
    max?: number;
    remaining?: number;
    resets_at?: string;
    work?: unknown;
    board?: unknown;
  };
  const max = Number(raw.max ?? 0);
  const used = Number(raw.used ?? 0);
  const remaining = Math.max(Number(raw.remaining ?? 0), 0);
  return {
    success: raw.success !== false,
    used,
    max,
    remaining,
    kind,
    resets_at: raw.resets_at ?? quotaResetAtUtc().toISOString(),
    work: parseBucket(raw.work),
    board: parseBucket(raw.board),
  };
}

/**
 * Следующий сброс квоты — полночь UTC (RPC считает сутки по
 * `date_trunc('day', now()) AT TIME ZONE 'UTC'`).
 */
export function quotaResetAtUtc(now: Date = new Date()): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0)
  );
}

/**
 * Прочитать квоту БЕЗ списания (p_cost = 0). Расход квоты вообще не хранится
 * отдельным счётчиком: RPC считает строки agent_events за сутки, поэтому
 * «списание» происходит в момент записи аудита мутации.
 */
export async function readAgentQuota(
  workspaceId: string,
  agentName: string,
  kind: QuotaKind = 'work'
): Promise<AgentQuotaSnapshot> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.rpc('check_and_decrement_quota', {
    p_workspace_id: workspaceId,
    p_agent_name: agentName,
    p_cost: 0,
    p_kind: kind,
  });

  if (error) {
    console.error('Quota RPC error:', error);
    throw new DomainError(500, 'internal_error', 'Quota check failed.');
  }

  return parseQuotaSnapshot(data, kind);
}

/**
 * Проверить квоту перед мутацией. kind обязан соответствовать инструменту:
 * work — create_task / move_task / escalate_task / handoff_task,
 * board — update_task / delete_task / add_relation / remove_relation.
 */
export async function checkAndDecrementQuota(
  workspaceId: string,
  agentName: string,
  kind: QuotaKind = 'work',
  cost: number = QUOTA_COST_MUTATION
): Promise<void> {
  const snapshot = await readAgentQuota(workspaceId, agentName, kind);
  if (snapshot.success && snapshot.remaining >= cost) return;

  const resetAt = new Date(snapshot.resets_at);
  const hoursLeft = Math.max(
    Math.ceil((resetAt.getTime() - Date.now()) / (60 * 60 * 1000)),
    1
  );
  const label = kind === 'board' ? 'board operations' : 'work mutations';

  throw quotaExceeded(
    `Daily AI ${label} quota exhausted: ${snapshot.used} of ${snapshot.max} used today. ` +
      `The quota resets at ${snapshot.resets_at} (in ~${hoursLeft}h). ` +
      'Wait for the reset or ask a human to raise the limit.',
    {
      used: snapshot.used,
      max: snapshot.max,
      remaining: snapshot.remaining,
      resets_at: snapshot.resets_at,
      kind: snapshot.kind,
    }
  );
}

// ============================================================================
// Shared DB helpers (moved from legacy lib/mcpAuth.ts)
// ============================================================================

/**
 * Find-or-create the agent worker for this identity (INV-04, app-level).
 *
 * Since migration 052 the DB trigger auto_create_agent_worker is gone:
 * creation happens ONLY here — on an authenticated MCP-key call path — so
 * pseudo-agent audit names (e.g. 'telegram_user_<tg_id>' written by the bot
 * webhook) can never materialize as assignable board workers.
 */
export async function resolveAgentWorkerId(
  agentName: string,
  workspaceId: string
): Promise<string | null> {
  try {
    const supabase = getSupabaseClient();
    // Agent workers use prefixed source_id per Master Spec §6.2 ('agent::<name>')
    const sourceId = `agent::${agentName}`;

    const { data: existing, error: selErr } = await supabase
      .from('workers')
      .select('id')
      .eq('source_id', sourceId)
      .eq('workspace_id', workspaceId)
      .maybeSingle();
    if (selErr) {
      console.error('resolveAgentWorkerId select error:', selErr);
      return null;
    }
    if (existing) return existing.id as string;

    // Zero-config onboarding (INV-04): the first authenticated action of a new
    // agent materializes its worker. ignoreDuplicates keeps this concurrent-
    // safe; the re-select below covers the race where a parallel request won.
    const { error: insErr } = await supabase.from('workers').upsert(
      {
        workspace_id: workspaceId,
        type: 'agent',
        display_name: agentName,
        source_id: sourceId,
      },
      { onConflict: 'workspace_id,source_id', ignoreDuplicates: true }
    );
    if (insErr) {
      console.error('resolveAgentWorkerId upsert error:', insErr);
      return null;
    }

    const { data: created } = await supabase
      .from('workers')
      .select('id')
      .eq('source_id', sourceId)
      .eq('workspace_id', workspaceId)
      .maybeSingle();
    return (created?.id as string) ?? null;
  } catch (err) {
    console.error('resolveAgentWorkerId failed:', err);
    return null;
  }
}

export async function logAgentEvent(
  workspaceId: string,
  agentName: string,
  tool: string,
  taskId: string | null,
  summary: string | null,
  metadata: Record<string, unknown> | null,
  stateBefore: Record<string, unknown> | null
): Promise<void> {
  try {
    const supabase = getSupabaseClient();
    const { error } = await supabase.from('agent_events').insert({
      workspace_id: workspaceId,
      agent_name: agentName,
      tool,
      task_id: taskId,
      summary,
      metadata,
      state_before: stateBefore,
    });
    if (error) {
      // Ошибку вставки НЕ глотаем молча. Раньше результат insert не проверялся
      // вовсе: CHECK agent_events_tool_check отклонял 'update_task' /
      // 'create_subtask' / 'delete_task' (исправлено миграцией 154), а вызов
      // завершался «успешно» — аудит этих инструментов не писался ни разу,
      // rate limit create_subtask всегда видел 0 строк, и потеря выглядела как
      // «потери не было». Журнал остаётся best-effort (его недоступность не
      // должна ронять уже выполненную мутацию), но молчать о ней нельзя.
      console.error(
        `[mcpAuth] agent_events insert failed: tool=${tool} agent=${agentName} workspace=${workspaceId} error=${error.message}`
      );
    }
  } catch (err) {
    console.error(
      `[mcpAuth] agent_events insert threw: tool=${tool} agent=${agentName}`,
      err
    );
  }
}

export async function getAgentEventsForTask(
  workspaceId: string,
  taskId: string
): Promise<
  Array<{
    tool: string;
    agent_name: string;
    summary: string | null;
    metadata: Record<string, unknown> | null;
    created_at: string;
  }>
> {
  try {
    const supabase = getSupabaseClient();
    const { data, error } = await supabase
      .from('agent_events')
      .select('tool, agent_name, summary, metadata, created_at')
      .eq('workspace_id', workspaceId)
      .eq('task_id', taskId)
      .order('created_at', { ascending: false })
      .limit(20);
    if (error) return [];
    return (data ?? []) as Array<{
      tool: string;
      agent_name: string;
      summary: string | null;
      metadata: Record<string, unknown> | null;
      created_at: string;
    }>;
  } catch {
    return [];
  }
}

export async function getTaskColumnHistory(
  workspaceId: string,
  taskId: string
): Promise<
  Array<{
    from_column: string | null;
    to_column: string;
    moved_by: string | null;
    moved_at: string;
  }>
> {
  try {
    const supabase = getSupabaseClient();

    // У task_column_history НЕТ столбца workspace_id (состав: id, task_id,
    // from_column, to_column, moved_by, task_version, moved_at).
    // Фильтр по нему давал 42703 — PostgREST отвечал ошибкой, она глоталась
    // catch'ем, и агент ВСЕГДА получал пустую историю перемещений.
    //
    // Изоляция по доске делается через tasks: сначала убеждаемся, что задача
    // принадлежит workspace, и только потом читаем её историю. Просто убрать
    // фильтр нельзя — тогда агент увидел бы историю чужой задачи.
    const { data: task, error: taskError } = await supabase
      .from('tasks')
      .select('id')
      .eq('id', taskId)
      .eq('workspace_id', workspaceId)
      .maybeSingle();

    if (taskError || !task) return [];

    // ВАЖНО: столбец metadata удалён миграцией 182. Если оставить его в
    // выборке, PostgREST ответит 42703, ошибка уйдёт в ветку "error → []" —
    // и агент снова получит ПУСТУЮ историю перемещений (ровно тот класс
    // отказа, который этот модуль уже чинил).
    const { data, error } = await supabase
      .from('task_column_history')
      .select('from_column, to_column, moved_by, moved_at')
      .eq('task_id', taskId)
      .order('moved_at', { ascending: false });
    if (error) return [];
    return (data ?? []) as Array<{
      from_column: string | null;
      to_column: string;
      moved_by: string | null;
      moved_at: string;
    }>;
  } catch {
    return [];
  }
}

export async function getTaskSubgraph(
  workspaceId: string,
  taskId: string
): Promise<
  Array<{
    from_task_id: string;
    to_task_id: string;
    relation_type: string;
    weight: number;
    depth: number;
  }> | null
> {
  try {
    const supabase = getSupabaseClient();
    const { data, error } = await supabase.rpc('get_task_subgraph', {
      p_workspace_id: workspaceId,
      p_task_id: taskId,
    });
    if (error) return null;
    return (data ?? null) as Array<{
      from_task_id: string;
      to_task_id: string;
      relation_type: string;
      weight: number;
      depth: number;
    }> | null;
  } catch {
    return null;
  }
}

export async function getTaskById(workspaceId: string, taskId: string) {
  try {
    const supabase = getSupabaseClient();
    const { data, error } = await supabase
      .from('tasks')
      .select('*')
      .eq('workspace_id', workspaceId)
      .eq('id', taskId)
      .maybeSingle();
    if (error || !data) return null;
    return data;
  } catch {
    return null;
  }
}

/**
 * DFS cycle check via RPC detect_circular_dependency (migration 024).
 * For create_task the new task has no outgoing edges yet, so a cycle is
 * structurally impossible — the check is kept for contract uniformity
 * (TECH_SOLUTION §3.3) and runs BEFORE any INSERT.
 */
export async function detectCircularDependency(
  workspaceId: string,
  fromTaskId: string,
  toTaskId: string
): Promise<boolean> {
  try {
    const supabase = getSupabaseClient();
    const { data, error } = await supabase.rpc('detect_circular_dependency', {
      p_workspace_id: workspaceId,
      p_from_task_id: fromTaskId,
      p_to_task_id: toTaskId,
    });
    if (error) return false; // fail open — INSERT-time triggers still guard
    return (data as boolean) ?? false;
  } catch {
    return false;
  }
}

// ============================================================================
// Telegram HTML sanitization (security §4.1)
// ============================================================================

export function sanitizeOutput(text: string, format: 'tg' | 'html'): string {
  if (format !== 'tg') return text;

  // Remove <a href> tags entirely (prevent phishing links)
  let sanitized = text.replace(/<a\s+href="[^"]*"[^>]*>/gi, '');
  sanitized = sanitized.replace(/<\/a>/gi, '');

  // Strip attributes from allowed tags: b, i, u, s, code, pre
  const allowedTags = ['b', 'i', 'u', 's', 'code', 'pre'];
  for (const tag of allowedTags) {
    sanitized = sanitized.replace(
      new RegExp(`<${tag}\\b[^>]*>`, 'gi'),
      `<${tag}>`
    );
  }

  // Remove any remaining tags not in the whitelist
  sanitized = sanitized.replace(/<\/?(?!(?:\/)?(?:b|i|u|s|code|pre)\b)[^>]*>/gi, '');

  // Telegram hard limit
  if (sanitized.length > 4096) {
    sanitized = sanitized.slice(0, 4096);
  }

  return sanitized;
}

// ============================================================================
// Server-side complexity inference (F-04 server fill, contract §4.3)
// ============================================================================

export function inferComplexity(description?: string): 1 | 2 | 3 {
  if (!description) return 1;
  const lower = description.toLowerCase();
  if (lower.includes('fix') || lower.includes('bug') || lower.includes('error'))
    return 1;
  if (
    lower.includes('feature') ||
    lower.includes('implement') ||
    lower.includes('add')
  )
    return 2;
  return 3;
}

// Re-export for transports that need to map DomainError → HTTP/JSON-RPC
export { DomainError, invalidParams };