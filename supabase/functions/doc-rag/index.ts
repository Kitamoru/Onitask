/**
 * Supabase Edge Function: doc-rag
 *
 * Релевантные фрагменты документов доски для get_task_context (ONIT-98).
 *
 * ЗАЧЕМ: до 2026-12-10 расчёт эмбеддинга жил в Vercel-роуте get_task_context —
 * внешний вызов модели на горячем пути чтения (нарушение A-01), ключ
 * NEURALDEEP_KEY в окружении Vercel, до 10 чанков в ответе. Теперь весь RAG
 * здесь: ключ в секретах Edge, Vercel только зовёт функцию.
 *
 * ПРАВИЛА:
 *  · вызывается только с service_role-ключом (иначе любой мог бы жечь эмбеддинги);
 *  · гейты те же, что в F-03 (INV-15): база знаний выключена → не идём;
 *    data_sharing_level = 'minimal' → контент наружу не уходит;
 *  · не больше двух чанков, длина чанка ограничена MAX_CHUNK_CHARS;
 *  · порог похожести сохранён: 0.68, для 'full' — 0;
 *  · любая ошибка деградирует в { docs: null } — контекст агента не падает.
 */
// @ts-nocheck
import { serve } from 'https://deno.land/std@0.190.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const EMBEDDING_URL = 'https://api.neuraldeep.ru/v1/embeddings';
const EMBEDDING_MODEL = 'e5-large';
const QUERY_PREFIX = 'query: ';
const MAX_CHUNKS = 2;
const MAX_CHUNK_CHARS = 1200;
const MIN_SIMILARITY = 0.68;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * Вызывающий — service_role. Сравнивать заголовок с Deno.env
 * SUPABASE_SERVICE_ROLE_KEY нельзя: в окружении Edge ключ может быть другой
 * формы (legacy JWT против нового sb_secret_), и тогда честный вызов из Vercel
 * получает 403. Поэтому читаем роль из самого токена — её подделать нельзя,
 * подпись проверяет шлюз (verify_jwt = true).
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

serve(async (req: Request) => {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const authHeader = req.headers.get('Authorization') ?? '';
  const authorized =
    (serviceKey !== '' && authHeader === `Bearer ${serviceKey}`) ||
    isServiceRoleToken(authHeader);
  if (!authorized) {
    return json({ error: 'forbidden' }, 403);
  }

  let body: { workspace_id?: string; task_id?: string } = {};
  try {
    body = await req.json();
  } catch {
    return json({ error: 'invalid_json' }, 400);
  }

  const workspaceId = body?.workspace_id;
  const taskId = body?.task_id;
  if (!workspaceId || !taskId) return json({ error: 'invalid_params' }, 400);

  try {
    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    // --- Гейты (INV-15) --------------------------------------------------------
    const { data: settings } = await supabase
      .from('workspace_settings')
      .select('data_sharing_level, doc_kb_config')
      .eq('workspace_id', workspaceId)
      .maybeSingle();

    const docKbEnabled = settings?.doc_kb_config?.enabled === true;
    const sharingLevel = settings?.data_sharing_level ?? 'standard';
    if (!docKbEnabled || sharingLevel === 'minimal') {
      return json({ docs: null, reason: 'gated' });
    }

    const apiKey = Deno.env.get('NEURALDEEP_KEY') ?? '';
    if (!apiKey) return json({ docs: null, reason: 'no_key' });

    // --- Задача ----------------------------------------------------------------
    const { data: task } = await supabase
      .from('tasks')
      .select('title, description')
      .eq('workspace_id', workspaceId)
      .eq('id', taskId)
      .maybeSingle();
    if (!task) return json({ docs: null, reason: 'task_not_found' });

    const queryText = `${task.title ?? ''} ${task.description ?? ''}`.trim();
    if (!queryText) return json({ docs: null });

    // --- Эмбеддинг запроса (сторона query, вектор задачи записан как passage) ---
    const res = await fetch(EMBEDDING_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: EMBEDDING_MODEL,
        input: `${QUERY_PREFIX}${queryText}`,
      }),
    });
    if (!res.ok) return json({ docs: null, reason: 'embedding_failed' });

    const embedding = (await res.json())?.data?.[0]?.embedding;
    if (!Array.isArray(embedding)) {
      return json({ docs: null, reason: 'embedding_invalid' });
    }

    // --- Поиск чанков -----------------------------------------------------------
    const { data: chunks, error } = await supabase.rpc('match_doc_chunks', {
      query_embedding: embedding,
      match_count: MAX_CHUNKS,
      min_similarity: sharingLevel === 'full' ? 0 : MIN_SIMILARITY,
      p_workspace_id: workspaceId,
    });
    if (error || !chunks || chunks.length === 0) return json({ docs: null });

    const docs = chunks.slice(0, MAX_CHUNKS).map((c: Record<string, any>) => ({
      filename: c.filename ?? '',
      section: c.meta_headers?.h2 ?? c.meta_headers?.h1 ?? '',
      content: String(c.content ?? '').slice(0, MAX_CHUNK_CHARS),
      similarity: typeof c.similarity === 'number' ? c.similarity : 0,
    }));

    return json({ docs });
  } catch {
    return json({ docs: null, reason: 'error' });
  }
});
