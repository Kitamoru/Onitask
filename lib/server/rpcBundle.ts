/**
 * RPC-бандлы шага 2 техплана нагрузки (docs/audit/load-implementation-plan.md,
 * §5 шаг 2 — подпункты 2.1–2.4, §5 шаг 3).
 *
 * Здесь живёт общий для трёх роутов чтения слой:
 *   * флаг включения нового пути (BUNDLE_RPC_ENABLED, по умолчанию выключен);
 *   * классификация ошибок RPC на два класса (A — конфигурационная, B — временная);
 *   * breaker: 3 неудачи подряд за окно 60 с ⇒ degraded, тяжёлый старый путь
 *     больше не выполняется;
 *   * счётчик отказов rpc_bundle_failures (per function) и логи.
 *
 * Классы ошибок (план §2.3):
 *   A — PGRST202 (функции нет — миграция не применена), 401/403 (не прошёл
 *       GRANT EXECUTE … TO service_role), 404 и прочие 4xx. Реакция: ОДИН
 *       fallback на старый путь; после 3 неудач подряд — degraded.
 *   B — 5xx, таймаут функции (SQLSTATE 57014), сетевой сбой. Реакция:
 *       ОДИН fallback на старый путь; после 3 неудач подряд — degraded.
 *
 *       ИЗМЕНЕНО 20.12.2026 (см. docs/audit/rpc-breaker-blackout-2026-12-20.md).
 *       Раньше первая же ошибка класса B открывала окно degraded на 60 с,
 *       и все чтения доски отдавали 503 целую минуту. ФАКТ из логов: один
 *       57014 → 503 на my-data и attention/queue на 60 с, при том что БД
 *       была жива (соседние запросы — 200 за 40-140 мс). Таймаут одного
 *       запроса — не «деградация БД»: старый путь без statement_timeout
 *       пакета при живой БД отвечает. Настоящая недоступность БД этим же
 *       правилом отсекается — старый путь тоже упадёт, и третья ошибка
 *       подряд откроет breaker.
 */

/** Имена четырёх RPC-функций миграции 174. */
import { logRpcMetricsIfDue, recordRpcCall } from './rpcMetrics';

export const RPC_BUNDLE_FN = {
  core: 'get_workspace_core',
  metrics: 'get_workspace_metrics',
  boardCounts: 'get_board_counts_bundle',
  attention: 'get_attention_bundle',
} as const;

/** Окно breaker'а: столько секунд после последней неудачи действует degraded. */
const FAILURE_WINDOW_MS = 60_000;

/** Сколько неудач подряд открывают breaker. */
const BREAKER_THRESHOLD = 3;

/**
 * Новый путь (RPC-бандл) включается флагом окружения.
 *
 * По умолчанию выключен — тогда роут идёт по старому пути без единой
 * правки в ответе. Включение/выключение — без редеплоя.
 */
export function isBundleRpcEnabled(): boolean {
  return process.env.BUNDLE_RPC_ENABLED === 'true';
}

export type BundleRpcOutcome<T> =
  | { status: 'ok'; data: T }
  /** Тяжёлый старый путь выполнять нельзя — отдаём облегчённый ответ. */
  | { status: 'degraded'; code: string }
  /** Конфигурационная ошибка: можно один раз откатиться на старый путь. */
  | { status: 'fallback'; code: string };

interface BreakerState {
  /** Неудачи подряд (в пределах окна). */
  failures: number;
  /** Момент последней неудачи (мс). */
  lastFailureAt: number;
  /** До какого момента действует degraded (мс). */
  degradedUntil: number;
}

const breakers = new Map<string, BreakerState>();

function getBreaker(fn: string): BreakerState {
  let state = breakers.get(fn);
  if (!state) {
    state = { failures: 0, lastFailureAt: 0, degradedUntil: 0 };
    breakers.set(fn, state);
  }
  return state;
}

/** Счётчик отказов по функции (для логов и тестов). */
export function getBundleRpcFailureCount(fn: string): number {
  return getBreaker(fn).failures;
}

/** Сброс состояния breaker'ов — только для тестов. */
export function resetBundleRpcState(): void {
  breakers.clear();
}

function httpStatusOf(error: unknown, status?: number): number {
  if (typeof status === 'number' && status > 0) return status;
  const err = (error ?? {}) as { status?: unknown; statusCode?: unknown; message?: unknown };
  if (typeof err.status === 'number') return err.status;
  if (typeof err.statusCode === 'number') return err.statusCode;
  const message = typeof err.message === 'string' ? err.message : '';
  const matched = /\b([45]\d\d)\b/.exec(message);
  return matched ? Number(matched[1]) : 0;
}

/**
 * Классификация ошибки RPC на класс A (конфигурационная) или B (временная).
 *
 * Коды приходят из PostgREST: PGRST202 — «функции нет»; 42501 — нет прав;
 * 57014 — сработал statement_timeout внутри функции.
 */
export function classifyBundleRpcError(
  error: unknown,
  status?: number,
): { code: string; klass: 'A' | 'B' } {
  const err = (error ?? {}) as { code?: unknown; message?: unknown };
  const rawCode = typeof err.code === 'string' ? err.code : '';
  const httpStatus = httpStatusOf(error, status);
  const code = rawCode || (httpStatus ? `http_${httpStatus}` : 'unknown');

  // A — конфигурационные: функции нет, прав нет, не найдено.
  if (rawCode === 'PGRST202') return { code, klass: 'A' };
  if (httpStatus === 401 || httpStatus === 403 || httpStatus === 404) return { code, klass: 'A' };
  if (rawCode === '42501') return { code, klass: 'A' };

  // B — временные: БД деградировала, таймаут, сеть.
  if (httpStatus >= 500) return { code, klass: 'B' };
  if (rawCode === '57014') return { code, klass: 'B' };
  if (httpStatus === 0) return { code, klass: 'B' };

  // Прочие 4xx — конфигурационные (ошибка формы запроса): один fallback.
  if (httpStatus >= 400) return { code, klass: 'A' };

  return { code, klass: 'B' };
}

function handleFailure(
  fn: string,
  code: string,
  klass: 'A' | 'B',
): BundleRpcOutcome<never> {
  const breaker = getBreaker(fn);
  const now = Date.now();

  // Отказ вне окна 60 с начинает счёт заново.
  if (now - breaker.lastFailureAt > FAILURE_WINDOW_MS) {
    breaker.failures = 0;
  }
  breaker.failures += 1;
  breaker.lastFailureAt = now;

  console.error(`rpc_bundle_failures{fn=${fn},code=${code}}`);

  if (klass === 'B') {
    // Таймаут/отмена ОДНОГО запроса — не «деградация БД».
    //
    // ФАКТ (20.12.2026, логи Production): один 57014 от RPC-бандла
    // открывал окно degraded на 60 с — все чтения доски отдавали 503 целую
    // минуту, и владелец видел «чёрный экран» и моргание, хотя БД была жива
    // (соседние запросы отвечали 200 за 40-140 мс). Состояние breaker'а
    // живёт в памяти процесса, поэтому на разных инстансах Vercel картина
    // различалась: часть отдавала 200, часть 503 — отсюда «скачет».
    //
    // Теперь класс B ведёт себя как класс A: до трёх неудач подряд — один
    // откат на старый путь, окно degraded на 60 с открывается только после
    // трёх неудач подряд.
    if (breaker.failures >= BREAKER_THRESHOLD) {
      breaker.degradedUntil = now + FAILURE_WINDOW_MS;
      console.error(`rpc_bundle_degraded{fn=${fn}} class=B breaker_open`);
      recordRpcCall(fn, 'degraded', 'breaker_open');
      logRpcMetricsIfDue();
      return { status: 'degraded', code };
    }
    recordRpcCall(fn, 'fallback', code);
    logRpcMetricsIfDue();
    return { status: 'fallback', code };
  }

  if (breaker.failures >= BREAKER_THRESHOLD) {
    breaker.degradedUntil = now + FAILURE_WINDOW_MS;
    console.error(`rpc_bundle_degraded{fn=${fn}} class=A breaker_open`);
    recordRpcCall(fn, 'degraded', code);
    logRpcMetricsIfDue();
    return { status: 'degraded', code };
  }

  recordRpcCall(fn, 'fallback', code);
  logRpcMetricsIfDue();
  return { status: 'fallback', code };
}

/**
 * Вызов RPC-функции бандла с breaker'ом.
 *
 * ok       — данные пришли, ответ собирается как раньше;
 * fallback — конфигурационная ошибка, откатываемся на старый путь (один раз);
 * degraded — временная ошибка или сработавший breaker: старый тяжёлый путь
 *            НЕ выполняется, отдаётся облегчённый ответ.
 */
export async function callBundleRpc<T>(
  fn: string,
  args: Record<string, unknown>,
  client: {
    rpc: (
      name: string,
      args: Record<string, unknown>,
    ) => Promise<{ data: unknown; error: unknown; status?: number }>;
  },
): Promise<BundleRpcOutcome<T>> {
  const breaker = getBreaker(fn);
  const now = Date.now();

  if (now < breaker.degradedUntil) {
    console.error(`rpc_bundle_degraded{fn=${fn}} breaker_open`);
    recordRpcCall(fn, 'degraded', 'breaker_open');
    logRpcMetricsIfDue();
    return { status: 'degraded', code: 'breaker_open' };
  }

  let response: { data: unknown; error: unknown; status?: number };
  try {
    response = await client.rpc(fn, args);
  } catch {
    // Сетевой сбой/таймаут на стороне клиента — класс B.
    return handleFailure(fn, 'network_error', 'B');
  }

  if (response?.error) {
    const { code, klass } = classifyBundleRpcError(response.error, response.status);
    return handleFailure(fn, code, klass);
  }

  // Успех сбрасывает счётчик неудач подряд.
  breaker.failures = 0;
  recordRpcCall(fn, 'ok');
  logRpcMetricsIfDue();
  return { status: 'ok', data: response.data as T };
}

// ─── Формы ответов RPC-бандлов (миграция 174) ──────────────────────────────

/** Ответ get_workspace_core. */
export interface WorkspaceCoreBundle {
  profile_id: string | null;
  workspace_ids: string[];
  membership_workspace_ids: string[];
  metrics_workspace_id: string | null;
  user_workers: Array<Record<string, unknown>>;
  workers: Array<Record<string, unknown>>;
  workspaces: Array<Record<string, unknown>>;
  sprints: Array<Record<string, unknown>>;
  settings: Array<{
    workspace_id: string;
    story_points_config: unknown;
    flow_config: unknown;
    enable_cognitive_budget: boolean | null;
    velocity_window_days: number | null;
  }>;
  statuses: Array<{ id: string; status: string | null }>;
  tasks: Array<Record<string, unknown>>;
  enrichments: Array<{
    task_id: string;
    story_points: number | null;
    ai_hint?: string | null;
    hint_sources?: unknown;
  }>;
  rework: Array<{
    task_id: string;
    from_column: string;
    to_column: string;
    moved_at: string;
  }>;
  waiting_agent_task_ids: string[];
  truncated: boolean;
  truncated_count: number;
}

/** Ответ get_workspace_metrics. */
export interface WorkspaceMetricsBundle {
  profile_id: string | null;
  metrics_workspace_id: string | null;
  sources: {
    review_backlog?: Array<Record<string, unknown>>;
    stuck?: Array<Record<string, unknown>>;
    orphan?: Array<Record<string, unknown>>;
    escalations?: Array<Record<string, unknown>>;
    waiting_agent?: Array<Record<string, unknown>>;
  };
  truncated: boolean;
  truncated_count: number;
}

/** Ответ get_board_counts_bundle. */
export interface BoardCountsBundle {
  profile_id: string | null;
  workspace_ids: string[];
  tasks: Array<Record<string, unknown>>;
  members: Array<Record<string, unknown>>;
  sprints: Array<Record<string, unknown>>;
  settings: Array<{ workspace_id: string; enable_cognitive_budget: boolean | null }>;
  review_backlog: Array<Record<string, unknown>>;
  stuck: Array<Record<string, unknown>>;
  orphan: Array<Record<string, unknown>>;
  escalations: Array<Record<string, unknown>>;
  truncated: boolean;
  truncated_count: number;
}

/** Ответ get_attention_bundle. */
export interface AttentionBundle {
  profile_id: string | null;
  workspace_ids: string[];
  sources: {
    review?: Array<Record<string, unknown>>;
    escalations?: Array<Record<string, unknown>>;
    orphan?: Array<Record<string, unknown>>;
    overload?: Array<Record<string, unknown>>;
    failed?: Array<Record<string, unknown>>;
    workers?: Array<Record<string, unknown>>;
    state?: Array<Record<string, unknown>>;
    waiting_agent?: Array<Record<string, unknown>>;
    stopped?: Array<Record<string, unknown>>;
    tasks?: Array<Record<string, unknown>>;
  };
  workspaces: Array<{ id: string; task_prefix: string | null }>;
  truncated: boolean;
  truncated_count: number;
}
