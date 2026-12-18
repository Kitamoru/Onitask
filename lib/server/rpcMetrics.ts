/**
 * Счётчики RPC-бандлов и минутный лог (решение Т4(б)).
 *
 * Зачем: по логам Vercel отказ видно только если запрос дождался ответа, а
 * ответ «доска недоступна» теперь 503 — по коду его не отличить от
 * неожиданной ошибки. Счётчики дают три вещи, которых нет в логах:
 *   * долю degraded/fallback по каждой функции (критерий Т-3 №15);
 *   * число ответов «доска недоступна» по роутам — то самые случаи, когда
 *     пользователь увидел пустую доску;
 *   * ошибки по кодам (57014, breaker_open и прочие) без разбора логов.
 *
 * Счётчики живут в памяти процесса: инстансы Vercel эфемерны, поэтому
 * агрегат — по минутному логу (его переживает пересоздание инстанса).
 */

/** Итоги по одной RPC-функции. */
export interface RpcFnCounters {
  calls: number;
  ok: number;
  degraded: number;
  fallback: number;
  errorsByCode: Record<string, number>;
}

const fnCounters = new Map<string, RpcFnCounters>();
/** Ответы «доска недоступна» (503) по роутам. */
const unavailableByRoute = new Map<string, number>();
/** Момент последнего минутного лога (мс). */
let lastLoggedAt = 0;

function countersFor(fn: string): RpcFnCounters {
  let counters = fnCounters.get(fn);
  if (!counters) {
    counters = { calls: 0, ok: 0, degraded: 0, fallback: 0, errorsByCode: {} };
    fnCounters.set(fn, counters);
  }
  return counters;
}

/** Итог одного вызова RPC-функции. */
export function recordRpcCall(
  fn: string,
  status: 'ok' | 'degraded' | 'fallback',
  code = '',
): void {
  const counters = countersFor(fn);
  counters.calls += 1;
  if (status === 'ok') {
    counters.ok += 1;
  } else if (status === 'degraded') {
    counters.degraded += 1;
  } else {
    counters.fallback += 1;
  }
  if (status !== 'ok' && code) {
    counters.errorsByCode[code] = (counters.errorsByCode[code] ?? 0) + 1;
  }
}

/** Ответ «доска недоступна» (503) — пользователю показали не данные. */
export function recordBoardUnavailable(route: string): void {
  unavailableByRoute.set(route, (unavailableByRoute.get(route) ?? 0) + 1);
}

/** Срез счётчиков — для тестов и отладочного вывода. */
export function snapshotRpcMetrics(): {
  fns: Record<string, RpcFnCounters>;
  unavailable: Record<string, number>;
  totalCalls: number;
} {
  const fns: Record<string, RpcFnCounters> = {};
  let totalCalls = 0;
  for (const [fn, counters] of fnCounters) {
    fns[fn] = { ...counters, errorsByCode: { ...counters.errorsByCode } };
    totalCalls += counters.calls;
  }
  const unavailable: Record<string, number> = {};
  for (const [route, count] of unavailableByRoute) {
    unavailable[route] = count;
  }
  return { fns, unavailable, totalCalls };
}

/** Сброс счётчиков — только для тестов. */
export function resetRpcMetrics(): void {
  fnCounters.clear();
  unavailableByRoute.clear();
  lastLoggedAt = 0;
}

/**
 * Минутный лог агрегатов. Вызывается на каждом вызове, но пишет не чаще
 * раза в минуту и только если была активность.
 */
export function logRpcMetricsIfDue(now: number = Date.now()): void {
  if (now - lastLoggedAt < 60_000) return;
  lastLoggedAt = now;
  const snapshot = snapshotRpcMetrics();
  if (snapshot.totalCalls === 0) return;
  console.info('rpc_bundle_metrics', JSON.stringify(snapshot));
}
