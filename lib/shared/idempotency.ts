// lib/shared/idempotency.ts
// Идемпотентность агентских вызовов (MCP §4.13).
//
// Проблема. Инструмент записи (create_task, move_task, add_comment, …) при
// повторе делает работу заново. Клиент, у которого истёк таймаут, не знает,
// дошёл вызов до сервера или нет, — повтор создаёт вторую задачу или второе
// сообщение в Telegram.
//
// Решение. Клиент передаёт idempotency_key. Первый вызов занимает ключ и
// выполняет мутацию; результат сохраняется. Повтор с тем же ключом и той же
// нагрузкой возвращает сохранённый результат, НЕ выполняя мутацию.
//
// Что хранится (миграция 171):
//   · ключ уникален в пределах (доска, агент, инструмент, ключ);
//   · request_hash — хеш полезной нагрузки: тот же ключ с другими аргументами
//     отклоняется (409 idempotency_key_conflict), а не отдаёт чужой результат;
//   · status: in_progress (вызов идёт) | completed (результат сохранён);
//   · expires_at — окно идемпотентности (24 часа), после него ключ свободен.
//
// Чего модуль НЕ делает: он не знает про квоты и права — это проверяет домен.
// Он не меняет результат вызова, а только решает, выполнять ли его.

import { getSupabaseClient, sha256 } from './mcpAuth';
import { DomainError, invalidParams, internalError } from './errors';

// ============================================================================
// Константы
// ============================================================================

/**
 * Инструменты, поддерживающие idempotency_key.
 *
 * Только инструменты ЗАПИСИ: у них повтор имеет побочный эффект. У read-only
 * инструментов повтор безопасен и без ключа — ключ там просто не принимается
 * (иначе клиент поверит в защиту, которой нет).
 */
export const IDEMPOTENCY_SUPPORTED_TOOLS = new Set([
  'create_task',
  'update_task',
  'create_tasks',
  'update_tasks',
  'move_task',
  'escalate_task',
  'handoff_task',
  'add_relation',
  'remove_relation',
  'add_comment',
  'send_message_to_chat',
  'delete_task',
  'attach_task_file',
  'update_doc_section',
]);

export const IDEMPOTENCY_KEY_MAX_LENGTH = 200;

/** Окно идемпотентности: столько живёт сохранённый результат. */
export const IDEMPOTENCY_RETENTION_HOURS = 24;

/**
 * Сколько считать «вызов ещё идёт», прежде чем признать его упавшим.
 * Ключ занимается на всё время выполнения мутации; если процесс агента или
 * сервер умерли, ключ не должен блокировать операцию навсегда.
 */
export const IDEMPOTENCY_IN_FLIGHT_STALE_SECONDS = 60;

// ============================================================================
// Ошибки
// ============================================================================

/** Тот же ключ, но другая нагрузка — это ошибка клиента, а не повтор. */
export const idempotencyKeyConflict = () =>
  new DomainError(
    409,
    'idempotency_key_conflict',
    'This idempotency_key was already used with different arguments. Use a new key for a different request.',
  );

/** Ключ занят: первый вызов с ним ещё выполняется. */
export const idempotencyInProgress = () =>
  new DomainError(
    409,
    'idempotency_in_progress',
    'A request with this idempotency_key is still in progress. Retry later with the same key.',
  );

// ============================================================================
// Канонизация нагрузки
// ============================================================================

/**
 * Стабильный JSON: ключи объектов отсортированы, undefined отброшен.
 * Нужен, чтобы хеш нагрузки не зависел от порядка полей в JSON-RPC.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(',') + ']';
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return (
    '{' +
    entries
      .map(([k, v]) => JSON.stringify(k) + ':' + canonicalJson(v))
      .join(',') +
    '}'
  );
}

/** Хеш полезной нагрузки вызова (без самого idempotency_key). */
export async function hashRequestPayload(payload: unknown): Promise<string> {
  return sha256(canonicalJson(payload));
}

// ============================================================================
// Валидация ключа
// ============================================================================

/**
 * Ключ идемпотентности из аргументов инструмента.
 * null — ключ не передан (тогда вызов выполняется как обычно).
 */
export function normalizeIdempotencyKey(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw invalidParams('idempotency_key must be a string.');
  }
  const key = raw.trim();
  if (key.length === 0) {
    throw invalidParams('idempotency_key must not be empty.');
  }
  if (key.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
    throw invalidParams(
      `idempotency_key must be at most ${IDEMPOTENCY_KEY_MAX_LENGTH} characters.`,
    );
  }
  return key;
}

/**
 * Ключ у инструмента, который идемпотентность не поддерживает, — ошибка
 * клиента: молча проглотить его хуже, чем отказать, потому что клиент будет
 * считать вызов защищённым от повторов.
 */
export function assertIdempotencySupported(tool: string): void {
  if (!IDEMPOTENCY_SUPPORTED_TOOLS.has(tool)) {
    throw invalidParams(
      `idempotency_key is not supported by '${tool}'.`,
    );
  }
}

// ============================================================================
// Хранилище
// ============================================================================

export interface IdempotencyScope {
  workspaceId: string;
  agentName: string;
  tool: string;
  key: string;
}

export type IdempotencyBegin =
  | { status: 'proceed' }
  | { status: 'replay'; response: unknown };

export interface IdempotencyStore {
  /**
   * Попытка занять ключ.
   *   proceed — ключ наш, вызов можно выполнять;
   *   replay  — ключ уже использован с той же нагрузкой, вернуть результат.
   */
  begin(scope: IdempotencyScope, requestHash: string): Promise<IdempotencyBegin>;
  /** Сохранить результат выполненного вызова. */
  complete(scope: IdempotencyScope, response: unknown): Promise<void>;
  /** Освободить ключ после ошибки — чтобы клиент мог повторить операцию. */
  release(scope: IdempotencyScope): Promise<void>;
}

/**
 * Postgres-хранилище идемпотентности (миграция 171).
 *
 * Порядок в begin():
 *   1. вставка с ignoreDuplicates — если ключ свободен, он наш (proceed);
 *   2. иначе читаем занятую строку:
 *      · другая нагрузка → 409 idempotency_key_conflict;
 *      · истёк срок → строка считается свободной, занимаем её заново;
 *      · status=completed → повтор: возвращаем сохранённый результат;
 *      · status=in_progress и строка «протухла» (вызов умер) → занимаем заново;
 *      · status=in_progress и строка свежая → 409 idempotency_in_progress.
 */
export const postgresIdempotencyStore: IdempotencyStore = {
  async begin(scope, requestHash) {
    const supabase = getSupabaseClient();
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(
      Date.now() + IDEMPOTENCY_RETENTION_HOURS * 3600_000,
    ).toISOString();

    const { data: inserted, error: insertError } = await supabase
      .from('mcp_idempotency_keys')
      .upsert(
        {
          workspace_id: scope.workspaceId,
          agent_name: scope.agentName,
          tool: scope.tool,
          idempotency_key: scope.key,
          request_hash: requestHash,
          status: 'in_progress',
          updated_at: nowIso,
          expires_at: expiresIso,
        },
        {
          onConflict: 'workspace_id,agent_name,tool,idempotency_key',
          ignoreDuplicates: true,
        },
      )
      .select('id')
      .maybeSingle();

    if (insertError) {
      console.error('idempotency insert failed:', insertError.message);
      throw internalError('Failed to reserve idempotency key.');
    }

    if (inserted?.id) {
      return { status: 'proceed' };
    }

    // Ключ занят — читаем занятую строку.
    const { data: row, error: selectError } = await supabase
      .from('mcp_idempotency_keys')
      .select('*')
      .eq('workspace_id', scope.workspaceId)
      .eq('agent_name', scope.agentName)
      .eq('tool', scope.tool)
      .eq('idempotency_key', scope.key)
      .maybeSingle();

    if (selectError) {
      console.error('idempotency read failed:', selectError.message);
      throw internalError('Failed to reserve idempotency key.');
    }

    if (!row) {
      // Гонка: строку удалили между вставкой и чтением — считаем ключ своим.
      return { status: 'proceed' };
    }

    const existing = row as unknown as Record<string, unknown>;
    const expiresAt = Date.parse((existing.expires_at as string) ?? '');
    const expired = Number.isFinite(expiresAt) && expiresAt <= Date.now();

    if (!expired && (existing.request_hash as string) !== requestHash) {
      throw idempotencyKeyConflict();
    }

    if (expired) {
      await takeover(scope, requestHash, expiresIso);
      return { status: 'proceed' };
    }

    if (existing.status === 'completed') {
      return { status: 'replay', response: existing.response ?? null };
    }

    // in_progress: считаем вызов умершим, если он не обновлялся дольше окна.
    const updatedAt = Date.parse((existing.updated_at as string) ?? '');
    const stale =
      !Number.isFinite(updatedAt) ||
      Date.now() - updatedAt > IDEMPOTENCY_IN_FLIGHT_STALE_SECONDS * 1000;

    if (!stale) {
      throw idempotencyInProgress();
    }

    await takeover(scope, requestHash, expiresIso);
    return { status: 'proceed' };
  },

  async complete(scope, response) {
    const supabase = getSupabaseClient();
    const { error } = await supabase
      .from('mcp_idempotency_keys')
      .update({
        status: 'completed',
        response: (response ?? null) as unknown as Record<string, unknown>,
        updated_at: new Date().toISOString(),
      })
      .eq('workspace_id', scope.workspaceId)
      .eq('agent_name', scope.agentName)
      .eq('tool', scope.tool)
      .eq('idempotency_key', scope.key)
      .eq('status', 'in_progress');

    if (error) {
      console.error('idempotency complete failed:', error.message);
    }
  },

  async release(scope) {
    const supabase = getSupabaseClient();
    const { error } = await supabase
      .from('mcp_idempotency_keys')
      .delete()
      .eq('workspace_id', scope.workspaceId)
      .eq('agent_name', scope.agentName)
      .eq('tool', scope.tool)
      .eq('idempotency_key', scope.key)
      .eq('status', 'in_progress');

    if (error) {
      console.error('idempotency release failed:', error.message);
    }
  },
};

/**
 * Перехват протухшего или освободившегося ключа: строка снова становится
 * нашей, хеш нагрузки обновляется (новый вызов с другими аргументами и тем
 * же ключом — уже не конфликт, а законная новая операция).
 */
async function takeover(
  scope: IdempotencyScope,
  requestHash: string,
  expiresIso: string,
): Promise<void> {
  const supabase = getSupabaseClient();
  const { error } = await supabase
    .from('mcp_idempotency_keys')
    .update({
      status: 'in_progress',
      request_hash: requestHash,
      updated_at: new Date().toISOString(),
      expires_at: expiresIso,
    })
    .eq('workspace_id', scope.workspaceId)
    .eq('agent_name', scope.agentName)
    .eq('tool', scope.tool)
    .eq('idempotency_key', scope.key);

  if (error) {
    console.error('idempotency takeover failed:', error.message);
    throw internalError('Failed to reserve idempotency key.');
  }
}

// ============================================================================
// Обёртка вызова
// ============================================================================

export interface IdempotentResult<T> {
  result: T;
  /** true — результат взят из хранилища, мутация не выполнялась. */
  replayed: boolean;
}

/**
 * Выполнить вызов инструмента с учётом ключа идемпотентности.
 *
 * Повтор с тем же ключом и той же нагрузкой возвращает сохранённый результат
 * и НЕ выполняет мутацию. При ошибке выполнения ключ освобождается: операцию
 * можно повторить с тем же ключом (свежий вызов, а не чужой результат).
 */
export async function runIdempotent<T>(
  store: IdempotencyStore,
  scope: IdempotencyScope,
  requestHash: string,
  run: () => Promise<T>,
): Promise<IdempotentResult<T>> {
  const begun = await store.begin(scope, requestHash);

  if (begun.status === 'replay') {
    return { result: begun.response as T, replayed: true };
  }

  try {
    const result = await run();
    // Бизнес-ошибка (success:false) НЕ кэшируется: ключ освобождается, и
    // клиент может повторить тот же вызов после устранения причины.
    if (isBusinessFailure(result)) {
      await store.release(scope);
      return { result, replayed: false };
    }
    await store.complete(scope, result);
    return { result, replayed: false };
  } catch (err) {
    await store.release(scope);
    throw err;
  }
}

/** Доменный признак бизнес-ошибки: { success: false, error: {...} }. */
function isBusinessFailure(result: unknown): boolean {
  return (
    typeof result === 'object' &&
    result !== null &&
    (result as { success?: unknown }).success === false
  );
}

/**
 * Обёртка вызова инструмента для транспортов (MCP и REST).
 *
 * Ключ берётся из аргументов (idempotency_key). Если ключа нет — вызов
 * выполняется как обычно. Если ключ есть, но инструмент его не поддерживает —
 * отказ (400): молча проглоченный ключ хуже явного отказа, потому что клиент
 * будет считать вызов защищённым от повторов.
 *
 * Нагрузка для хеста — аргументы БЕЗ самого ключа: тот же ключ с теми же
 * аргументами — это повтор, с другими — ошибка клиента.
 */
export async function runIdempotentTool<T>(opts: {
  workspaceId: string;
  agentName: string;
  tool: string;
  args: Record<string, unknown>;
  run: () => Promise<T>;
}): Promise<IdempotentResult<T>> {
  const key = normalizeIdempotencyKey(opts.args.idempotency_key);
  if (key === null) {
    return { result: await opts.run(), replayed: false };
  }

  assertIdempotencySupported(opts.tool);

  // dry_run — только предпросмотр: ключ не занимается и не сохраняется.
  if (opts.args.dry_run === true) {
    return { result: await opts.run(), replayed: false };
  }

  const payload = { ...opts.args };
  delete payload.idempotency_key;

  const requestHash = await hashRequestPayload(payload);
  const scope: IdempotencyScope = {
    workspaceId: opts.workspaceId,
    agentName: opts.agentName,
    tool: opts.tool,
    key,
  };

  return runIdempotent(postgresIdempotencyStore, scope, requestHash, opts.run);
}
