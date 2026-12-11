/**
 * Supabase Edge Function: task-search
 *
 * Смысловой поиск по задачам (ONIT-105).
 *
 * ЗАЧЕМ: эмбеддинг запроса считается здесь, а не в Vercel-роуте — A-01 (внешний
 * вызов модели не на горячем пути чтения) и ключ NEURALDEEP_KEY остаётся в
 * секретах Edge. Ровно так же устроен `doc-rag` (ONIT-98).
 *
 * ПРАВИЛА:
 *  · вызывается только с service_role-ключом (иначе любой жег бы эмбеддинги);
 *  · модель `e5-large`, сторона запроса — префикс `query: ` (ADR-2026-09-27);
 *  · кеш эмбеддинга по хешу запроса: лимит NeuralDeep 60 RPM общий на
 *    enrich-task / task-embed / doc-process / doc-rag, поиск — пятый потребитель;
 *  · гейт INV-15: при `data_sharing_level = 'minimal'` запрос наружу не уходит;
 *  · любая ошибка деградирует в пустой список — лексика уже показана.
 */
// @ts-nocheck
import { serve } from 'https://deno.land/std@0.190.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const EMBEDDING_URL = 'https://api.neuraldeep.ru/v1/embeddings';
const EMBEDDING_MODEL = 'e5-large';
const QUERY_PREFIX = 'query: ';
const MAX_QUERY_CHARS = 200;
const DEFAULT_LIMIT = 20;
/**
 * Порог косинуса. Подобран по проду: тематические запросы дают 0.83–0.87,
 * а «как найти задачу по номеру» тянуло рецепты с 0.79–0.80. При 0.75 выдача
 * была шумной — половина результатов не имела отношения к запросу.
 */
const MIN_SIMILARITY = 0.82;
const EMBEDDING_TIMEOUT_MS = 15_000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 200;

/** Кеш эмбеддингов: хеш нормализованного запроса → вектор. */
const embeddingCache = new Map<string, { embedding: number[]; expiresAt: number }>();

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * Вызывающий — service_role. Сравнивать заголовок с Deno.env
 * SUPABASE_SERVICE_ROLE_KEY нельзя: в окружении Edge ключ может быть другой
 * формы (legacy JWT против sb_secret_), и честный вызов из Vercel получил бы
 * 403. Роль читается из самого токена — подпись проверяет шлюз.
 */
function isServiceRoleToken(authHeader: string): boolean {
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(
      atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')),
    );
    return payload?.role === 'service_role';
  } catch {
    return false;
  }
}

async function hashQuery(query: string): Promise<string> {
  const data = new TextEncoder().encode(query);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function fetchEmbedding(query: string, apiKey: string): Promise<number[] | null> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), EMBEDDING_TIMEOUT_MS);
  try {
    const res = await fetch(EMBEDDING_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: EMBEDDING_MODEL,
        input: `${QUERY_PREFIX}${query}`,
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const embedding = (await res.json())?.data?.[0]?.embedding;
    return Array.isArray(embedding) ? embedding : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

serve(async (req: Request) => {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const authHeader = req.headers.get('Authorization') ?? '';
  const authorized =
    (serviceKey !== '' && authHeader === `Bearer ${serviceKey}`) ||
    isServiceRoleToken(authHeader);
  if (!authorized) return json({ error: 'forbidden' }, 403);

  let body: { query?: string; workspace_ids?: string[]; limit?: number } = {};
  try {
    body = await req.json();
  } catch {
    return json({ error: 'invalid_json' }, 400);
  }

  const query = String(body?.query ?? '').trim();
  const workspaceIds = Array.isArray(body?.workspace_ids)
    ? body.workspace_ids.filter((id) => typeof id === 'string' && id.length > 0)
    : [];
  const limit = Math.max(
    1,
    Math.min(Number(body?.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT, 100),
  );

  if (!query) return json({ error: 'empty_query' }, 400);
  if (query.length > MAX_QUERY_CHARS) return json({ error: 'query_too_long' }, 400);
  if (workspaceIds.length === 0) return json({ items: [], reason: 'no_workspaces' });

  try {
    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    // --- Гейт INV-15 ---------------------------------------------------------
    const { data: settings } = await supabase
      .from('workspace_settings')
      .select('workspace_id, data_sharing_level')
      .in('workspace_id', workspaceIds);

    const restricted = (settings ?? []).some(
      (row: Record<string, unknown>) => row?.data_sharing_level === 'minimal',
    );
    if (restricted) return json({ items: [], reason: 'gated' });

    const apiKey = Deno.env.get('NEURALDEEP_KEY') ?? '';
    if (!apiKey) return json({ items: [], reason: 'no_key' });

    // --- Эмбеддинг запроса (с кешем по хешу) ---------------------------------
    const cacheKey = await hashQuery(query);
    const cached = embeddingCache.get(cacheKey);
    let embedding: number[] | null = null;
    if (cached && cached.expiresAt > Date.now()) {
      embedding = cached.embedding;
    } else {
      embedding = await fetchEmbedding(query, apiKey);
      if (!embedding) return json({ items: [], reason: 'embedding_failed' });
      if (embeddingCache.size >= CACHE_MAX_ENTRIES) {
        const oldest = embeddingCache.keys().next().value;
        if (oldest) embeddingCache.delete(oldest);
      }
      embeddingCache.set(cacheKey, { embedding, expiresAt: Date.now() + CACHE_TTL_MS });
    }

    // --- Поиск по векторам задач ---------------------------------------------
    const { data: rows, error } = await supabase.rpc('search_tasks_semantic', {
      query_embedding: embedding,
      p_workspace_ids: workspaceIds,
      p_match_count: limit,
      p_min_similarity: MIN_SIMILARITY,
    });
    if (error) return json({ items: [], reason: 'rpc_failed' });

    const items = (rows ?? []).map((row: Record<string, any>) => ({
      id: row.id,
      workspace_id: row.workspace_id,
      title: row.title ?? '',
      task_number: row.task_number ?? null,
      column: row.column_name ?? null,
      priority: row.priority ?? null,
      similarity: typeof row.similarity === 'number' ? row.similarity : 0,
    }));

    return json({ items });
  } catch {
    return json({ items: [], reason: 'error' });
  }
});
