/**
 * Supabase Edge Function: enrich_task
 *
 * F-03 Card Enrichment Pipeline (onitask_ai_.md §2, ai_hint v2 ТР 2027-01-02).
 *
 * Triggered by enrichment_queue entries with type='card'.
 * Reads task + workspace settings, builds evidence cards (related/comments/
 * subtasks/history/doc + contextual sprint/workspace_context), calls NeuralDeep
 * qwen3.6-35b-a3b-noreason in JSON mode (system+user), selects hint_options via
 * deterministic selector and writes cognitive_weight / ai_hint / hint_sources /
 * story_points / suggested_tags / anomaly into task_enrichments + tasks.
 *
 * Master Spec §6.5 (enrichment_queue), §6.6 (task_enrichments), §6.16 (task_relations)
 * A-1: Vercel не участвует (Async Cold Path)
 * A-6: один вызов модели на задачу (без fallback chain)
 * INV-05: workspace_id передаётся явно
 * INV-14: workspace_context (Admin, manual) никогда не пишется системой
 */

// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js

import { serve } from 'https://deno.land/std@0.190.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { z } from 'https://esm.sh/zod@3';
import { buildStoryPointCalibrationBlock } from './storyPointCalibration.ts';
import { buildEnrichmentMessages, createDataWrapper } from './prompt.ts';
import { MAX_EMBEDDING_CHARS, truncateForEmbedding } from '../_shared/embeddingInput.ts';
import { HINT_PROMPT_VERSION } from './hintOutput.ts';
import {
  buildAudience,
  buildCommentCards,
  buildDocCards,
  buildHistoryCard,
  buildRelatedCards,
  buildSubtasksCard,
  buildTopicWords,
  stableCardsJson,
  type EvidenceCard,
  type RawComment,
  type RawDoc,
  type RawSubtask,
  type RelatedInput,
} from './hintContext.ts';
import { evaluateHintOptions, gateAnomaly } from './hintOrchestrator.ts';

/**
 * P1-6: Bearer-аутентификация фонового воркера по секрету из Vault
 * (RPC get_background_worker_secret, service_role). Fail-closed: любая
 * ошибка RPC/сети/отсутствие заголовка → 401 до выполнения работы.
 */
function timingSafeCompare(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const bufA = enc.encode(a);
  const bufB = enc.encode(b);
  if (bufA.length !== bufB.length) {
    let dummy = 0;
    for (let i = 0; i < bufA.length; i++) dummy |= bufA[i] ^ bufA[i];
    return false;
  }
  let diff = 0;
  for (let i = 0; i < bufA.length; i++) diff |= bufA[i] ^ bufB[i];
  return diff === 0;
}

async function isAuthorized(req: Request): Promise<boolean> {
  const authHeader = req.headers.get('Authorization');
  if (!authHeader?.startsWith('Bearer ')) return false;
  const provided = authHeader.slice('Bearer '.length);
  const supabaseUrl = Deno.env.get('SB_URL') || '';
  const supabaseKey = Deno.env.get('SB_SERVICE_ROLE_KEY') || '';
  if (!supabaseUrl || !supabaseKey) return false;
  try {
    const supabase = createClient(supabaseUrl, supabaseKey);
    const { data, error } = await supabase.rpc('get_background_worker_secret');
    if (error || typeof data !== 'string' || !data) return false;
    return timingSafeCompare(provided, data);
  } catch {
    return false;
  }
}

// ═══════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════

interface EnrichmentJob {
  id: string;
  workspace_id: string;
  payload: {
    task_id?: string;
    mode?: 'light' | 'standard';
  } | null;
}

interface TaskRow {
  id: string;
  workspace_id: string;
  title: string;
  description: string | null;
  column: string;
  is_inbox: boolean | null;
  parent_task_id: string | null;
  enrichment_strategy: string | null;
  needs_human: boolean | null;
  assigned_to: string | null;
  sprint_id: string | null;
  task_number: number | null;
  version: number;
  updated_at: string;
  cognitive_weight: number | null;
  embedding: number[] | null;
  embedding_hash: string | null;
  metadata: Record<string, unknown> | null;
}

interface CurrentTaskState {
  title: string;
  description: string | null;
  column: string;
  is_inbox: boolean | null;
  parent_task_id: string | null;
  enrichment_strategy: string | null;
  version: number;
  sprint_id: string | null;
  task_number: number | null;
}

interface WorkspaceSettings {
  workspace_context: string | null;
  data_sharing_level: string | null;
  doc_kb_config: { enabled?: boolean } | null;
  story_points_config: {
    enabled?: boolean;
    estimation_type?: 'hours' | 'days' | 'abstract';
    values?: number[];
    hours_per_sp?: Record<string, string>;
    reference_tasks?: Record<string, { task_id: string; full_id?: string | null; title?: string | null }>;
  } | null;
}

interface EnrichmentResult {
  ai_hint?: string | null;
  hint_options?: unknown;
  anomaly: { type: 'duplicate' | 'stale'; description: string; severity: 'high' | 'medium' } | null;
  cognitive_weight: 1 | 2 | 3;
  story_points: 1 | 2 | 3 | 5 | 8 | null;
  suggested_tags: string[];
}

// ═══════════════════════════════════════════════════════
// Constants
// ═══════════════════════════════════════════════════════

const NEURALDEEP_URL = 'https://api.neuraldeep.ru/v1';
const MODEL = 'qwen3.6-35b-a3b-noreason';

/**
 * МОДЕЛЬ ЭМБЕДДИНГОВ (2026-09-27, решение владельца).
 * Единая модель e5-large для задач и документов; асимметричные префиксы
 * обязательны: passage: при записи, query: при поиске.
 */
const EMBEDDING_MODEL = 'e5-large';
const PASSAGE_PREFIX = 'passage: ';
const QUERY_PREFIX = 'query: ';

const MAX_RETRIES = 3;
const RELATED_MATCH_COUNT = 10;
const RELATED_MATCH_COUNT_MINIMAL = 6;
const RELATED_MIN_SIMILARITY = 0.82;
const DUP_THRESHOLD = 0.7;
const DUP_LIMIT = 5;
const BATCH_CLAIM_LIMIT = 5;
const BATCH_LEASE_SECONDS = 600;
const BATCH_TIME_BUDGET_MS = 45_000;
const JOB_START_CUTOFF_MS = BATCH_TIME_BUDGET_MS - 15_000;
const MEMORY_MATCH_COUNT = 5;
const MEMORY_MIN_SIMILARITY = 0.75;

// Пороги Doc RAG по data_sharing_level (onitask_ai_.md §2.2, INV-15).
const DOC_RAG_MIN_SIMILARITY_STANDARD = 0.68;
const DOC_RAG_MATCH_COUNT_STANDARD = 3;
const DOC_RAG_MATCH_COUNT_FULL = 10;

// ═══════════════════════════════════════════════════════
// Zod schema
// ═══════════════════════════════════════════════════════

const enrichmentResponseSchema = z.object({
  ai_hint: z.string().nullish(),
  hint_options: z.unknown().nullish(),
  anomaly: z.object({
    type: z.enum(['duplicate', 'stale']),
    description: z.string(),
    severity: z.enum(['high', 'medium']),
  }).nullable(),
  cognitive_weight: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  story_points: z.union([
    z.literal(1), z.literal(2), z.literal(3), z.literal(5), z.literal(8), z.null(),
  ]),
  suggested_tags: z.array(z.string()),
});

// ═══════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════

async function sha256Hex(input: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(input);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Compute SHA-256 hash of task content for embedding cache validation.
 * ai_.md §2.2 шаг 2: SHA-256 от (title + '\0' + description).
 */
async function computeContentHash(title: string, description: string | null): Promise<string> {
  return sha256Hex(`${title}\0${description ?? ''}`);
}

/**
 * Generate embedding via NeuralDeep (e5-large) for RAG semantic search.
 * `prefix` обязателен: e5-large различает стороны корпуса.
 */
async function generateEmbedding(
  text: string,
  apiKey: string,
  prefix: string,
): Promise<number[]> {
  const res = await fetch(`${NEURALDEEP_URL}/embeddings`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: EMBEDDING_MODEL,
      input: truncateForEmbedding(`${prefix}${text}`, MAX_EMBEDDING_CHARS),
    }),
  });

  if (!res.ok) {
    const error = await res.text();
    throw new Error(`NeuralDeep embedding failed: ${res.status} ${error}`);
  }

  const data = await res.json();
  return data.data[0].embedding as number[];
}

/**
 * Call NeuralDeep in JSON mode with system + user messages (A-6).
 */
async function callNeuralDeep(
  messages: { system: string; user: string },
  apiKey: string,
): Promise<EnrichmentResult> {
  const res = await fetch(`${NEURALDEEP_URL}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: 'system', content: messages.system },
        { role: 'user', content: messages.user },
      ],
      response_format: { type: 'json_object' },
      temperature: 0.2,
    }),
  });

  if (!res.ok) {
    const error = await res.text();
    throw new Error(`NeuralDeep chat failed: ${res.status} ${error}`);
  }

  const data = await res.json();
  const raw = data.choices?.[0]?.message?.content;
  if (!raw) throw new Error('NeuralDeep returned empty content');

  return enrichmentResponseSchema.parse(JSON.parse(raw));
}

/**
 * Realtime push to workspace channel (onitask_ai_.md §2.7/§2.8).
 */
async function realtimePush(
  supabase: ReturnType<typeof createClient>,
  workspaceId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await supabase.channel(`workspace:${workspaceId}`).httpSend('enrichment', payload);
  } catch (err) {
    console.error('enrich-task: realtime push failed', err);
  }
}

/**
 * Overscoped heuristic (onitask_ai_.md §2.3).
 * Computed server-side — LLM never returns 'overscoped' anomaly.
 */
function isOverscoped(task: TaskRow): boolean {
  const text = `${task.title} ${task.description ?? ''}`.trim();
  if (text.length > 500) return true;
  const actionVerbs = (text.match(/\b(создать|сделать|написать|подготовить|проверить|исправить|добавить|удалить|настроить|разработать|протестировать|задеплоить|собрать|оптимизировать|реализовать)\b/gi) ?? []).length;
  return actionVerbs >= 3;
}

/** Ошибки всех update очереди проверяются. */
async function setJobStatus(
  supabase: ReturnType<typeof createClient>,
  jobId: string,
  patch: Record<string, unknown>,
  expectStatus?: string,
): Promise<boolean> {
  let query = supabase.from('enrichment_queue').update(patch).eq('id', jobId);
  if (expectStatus) query = query.eq('status', expectStatus);
  const { error } = await query;
  if (error) {
    console.error('enrich-task: queue update failed', error);
    return false;
  }
  return true;
}

async function markJobDone(supabase: ReturnType<typeof createClient>, jobId: string): Promise<void> {
  await setJobStatus(supabase, jobId, { status: 'done', processed_at: new Date().toISOString() });
}

interface AudienceInfo {
  audience: 'human' | 'agent' | 'unknown';
  workerType: string | null;
}

async function loadAudience(
  supabase: ReturnType<typeof createClient>,
  task: TaskRow,
): Promise<AudienceInfo> {
  if (!task.assigned_to) return { audience: 'unknown', workerType: null };
  const { data, error } = await supabase
    .from('workers')
    .select('type')
    .eq('id', task.assigned_to)
    .eq('workspace_id', task.workspace_id)
    .maybeSingle();
  if (error) {
    console.error('enrich-task: audience lookup failed', error);
    return { audience: 'unknown', workerType: null };
  }
  const workerType = typeof data?.type === 'string' ? data.type : null;
  return { audience: buildAudience(workerType), workerType };
}

async function loadLinkedTaskIds(
  supabase: ReturnType<typeof createClient>,
  task: TaskRow,
): Promise<Set<string>> {
  const ids = new Set<string>();
  try {
    const { data, error } = await supabase
      .from('task_relations')
      .select('from_task_id, to_task_id')
      .eq('workspace_id', task.workspace_id)
      .or(`from_task_id.eq.${task.id},to_task_id.eq.${task.id}`);
    if (error) {
      console.error('enrich-task: task_relations lookup failed', error);
      return ids;
    }
    for (const row of data ?? []) {
      if (row.from_task_id === task.id) {
        if (row.to_task_id) ids.add(row.to_task_id);
      } else if (row.to_task_id === task.id) {
        if (row.from_task_id) ids.add(row.from_task_id);
      }
    }
  } catch (err) {
    console.error('enrich-task: task_relations unexpected error', err);
  }
  return ids;
}

interface RelatedLoadResult {
  cards: EvidenceCard[];
  evidence: EvidenceCard[];
}

async function loadRelatedCards(
  supabase: ReturnType<typeof createClient>,
  task: TaskRow,
  opts: { queryEmbedding: number[] | null; sharingLevel: string; taskPrefix: string; linkedIds: Set<string> },
): Promise<RelatedLoadResult> {
  const empty: RelatedLoadResult = { cards: [], evidence: [] };
  const queryEmbedding = opts.queryEmbedding;

  const matchCount = opts.sharingLevel === 'minimal'
    ? RELATED_MATCH_COUNT_MINIMAL
    : RELATED_MATCH_COUNT;
  let semanticRes: any = { data: [], error: null };
  let dupRes: any = { data: [], error: null };
  try {
    const [sRes, dRes] = await Promise.all([
      queryEmbedding
        ? supabase.rpc('match_tasks', {
            query_embedding: queryEmbedding,
            match_count: matchCount,
            min_similarity: RELATED_MIN_SIMILARITY,
            exclude_task_id: task.id,
            p_workspace_id: task.workspace_id,
          })
        : Promise.resolve({ data: [], error: null }),
      supabase.rpc('find_duplicate_tasks', {
        p_task_id: task.id,
        p_title: task.title,
        p_workspace_id: task.workspace_id,
        p_threshold: DUP_THRESHOLD,
      }),
    ]);
    semanticRes = sRes;
    dupRes = dRes;
  } catch (err) {
    console.error('enrich-task: related RPC failed (degraded mode)', err);
    return empty;
  }
  if (semanticRes.error) console.error('enrich-task: match_tasks failed', semanticRes.error);
  if (dupRes.error) console.error('enrich-task: find_duplicate_tasks failed', dupRes.error);

  const semanticRaw: any[] = Array.isArray(semanticRes.data) ? semanticRes.data : [];
  const lexicalRaw: any[] = (Array.isArray(dupRes.data) ? dupRes.data : []).slice(0, DUP_LIMIT);
  const candidateIds: string[] = Array.from(new Set([
    ...semanticRaw.map((r: any) => r?.task_id).filter(Boolean),
    ...lexicalRaw.map((r: any) => r?.id).filter(Boolean),
  ]));
  if (candidateIds.length === 0) return empty;

  const { data: rows, error: rowsError } = await supabase
    .from('tasks')
    .select('id, title, description, column, task_number, parent_task_id, is_inbox, enrichment_strategy')
    .in('id', candidateIds)
    .eq('workspace_id', task.workspace_id);
  if (rowsError) {
    console.error('enrich-task: related candidate lookup failed', rowsError);
    return empty;
  }
  const rowById = new Map<string, any>();
  for (const row of rows ?? []) rowById.set(row.id, row);

  const eligible = (row: any): boolean => Boolean(
    row &&
    row.id !== task.id &&
    !row.parent_task_id &&
    row.is_inbox !== true &&
    row.enrichment_strategy !== 'skip' &&
    !opts.linkedIds.has(row.id) &&
    row.task_number != null &&
    row.title,
  );

  const semantic: RelatedInput[] = [];
  for (const r of semanticRaw) {
    const row = rowById.get(r?.task_id);
    if (!eligible(row)) continue;
    semantic.push({
      task_id: row.id,
      full_id: `${opts.taskPrefix}-${row.task_number}`,
      title: row.title,
      description: row.description ?? null,
      column: row.column,
      similarity: typeof r.similarity === 'number' ? r.similarity : null,
      origin: 'semantic',
    });
  }
  const lexical: RelatedInput[] = [];
  for (const r of lexicalRaw) {
    const row = rowById.get(r?.id);
    if (!eligible(row)) continue;
    lexical.push({
      task_id: row.id,
      full_id: `${opts.taskPrefix}-${row.task_number}`,
      title: row.title,
      description: row.description ?? null,
      column: row.column,
      similarity: typeof r.similarity === 'number' ? r.similarity : null,
      origin: 'lexical',
    });
  }
  if (semantic.length === 0 && lexical.length === 0) return empty;

  const cards = buildRelatedCards(semantic, lexical, {
    max: 3,
    includeSnippet: opts.sharingLevel !== 'minimal',
    minimal: opts.sharingLevel === 'minimal',
    taskTitle: task.title,
    taskDescription: task.description,
  });
  return { cards, evidence: cards.filter((c) => c.evidence === true) };
}

async function loadCommentCards(
  supabase: ReturnType<typeof createClient>,
  task: TaskRow,
  sharingLevel: string,
): Promise<EvidenceCard[]> {
  if (sharingLevel === 'minimal') return [];
  const select = 'id, body, created_at, author_type, author_name, source';
  const { data: live, error: liveError } = await supabase
    .from('task_comments')
    .select(select)
    .eq('task_id', task.id)
    .eq('workspace_id', task.workspace_id)
    .is('deleted_at', null)
    .not('source', 'in', '(result,subtask,cron,system)')
    .order('created_at', { ascending: false })
    .limit(20);
  if (liveError) {
    console.error('enrich-task: comments query failed', liveError);
    return [];
  }
  let all: any[] = Array.isArray(live) ? [...live] : [];
  if (all.length < 3) {
    const { data: sys, error: sysError } = await supabase
      .from('task_comments')
      .select(select)
      .eq('task_id', task.id)
      .eq('workspace_id', task.workspace_id)
      .is('deleted_at', null)
      .eq('source', 'system')
      .order('created_at', { ascending: false })
      .limit(3);
    if (sysError) console.error('enrich-task: system comments query failed', sysError);
    else if (Array.isArray(sys)) all = all.concat(sys);
  }
  return buildCommentCards(all as RawComment[], 3);
}

async function loadSubtasks(
  supabase: ReturnType<typeof createClient>,
  task: TaskRow,
  sharingLevel: string,
  taskPrefix: string,
): Promise<{ card: EvidenceCard | null; items: any[] }> {
  const none = { card: null, items: [] };
  if (sharingLevel === 'minimal') return none;
  const { data, error } = await supabase
    .from('tasks')
    .select('id, title, column, task_number, subtask_index')
    .eq('workspace_id', task.workspace_id)
    .eq('parent_task_id', task.id)
    .neq('column', 'done')
    .order('subtask_index', { ascending: true })
    .limit(5);
  if (error) {
    console.error('enrich-task: subtasks query failed', error);
    return none;
  }
  const items: RawSubtask[] = [];
  for (const row of data ?? []) {
    const fullId = task.task_number != null && row.subtask_index != null
      ? `${taskPrefix}-${task.task_number}-SUB-${row.subtask_index}`
      : (row.task_number != null ? `${taskPrefix}-${row.task_number}` : null);
    if (!fullId || !row.title) continue;
    items.push({
      id: row.id,
      full_id: fullId,
      title: row.title,
      column: row.column,
      subtask_index: row.subtask_index,
    });
  }
  const card = buildSubtasksCard(items);
  const facts = items.map((s) => ({ full_id: s.full_id, title: s.title, column: s.column }));
  return { card, items: facts };
}

async function loadHistoryCard(
  supabase: ReturnType<typeof createClient>,
  task: TaskRow,
  sharingLevel: string,
): Promise<EvidenceCard | null> {
  if (sharingLevel === 'minimal') return null;
  const { count, error } = await supabase
    .from('task_column_history')
    .select('id', { count: 'exact', head: true })
    .eq('task_id', task.id)
    .eq('from_column', 'review')
    .eq('to_column', 'in_progress');
  if (error) console.error('enrich-task: history count failed', error);
  const meta = task.metadata && typeof task.metadata === 'object' ? task.metadata : null;
  const rawReason = meta && typeof (meta as any).last_fix_reason === 'string'
    ? (meta as any).last_fix_reason
    : null;
  return buildHistoryCard(error ? 0 : (count ?? 0), rawReason);
}

async function loadSprintContext(
  supabase: ReturnType<typeof createClient>,
  workspaceId: string,
  sharingLevel: string,
): Promise<{ name: string; goal: string | null } | null> {
  if (sharingLevel === 'minimal') return null;
  try {
    const { data, error } = await supabase.rpc('get_workspace_operational_context', {
      p_workspace_id: workspaceId,
    });
    if (error || !data) {
      if (error) console.error('enrich-task: operational context RPC failed', error);
      return null;
    }
    const sprint = (data as any).sprint;
    if (!sprint) return null;
    const name = typeof sprint.name === 'string' ? sprint.name : '';
    const goal = typeof sprint.goal === 'string' ? sprint.goal : null;
    if (!name && !goal) return null;
    return { name, goal };
  } catch (err) {
    console.error('enrich-task: sprint context unexpected error', err);
    return null;
  }
}

async function loadDocCards(
  supabase: ReturnType<typeof createClient>,
  task: TaskRow,
  opts: { queryText: string; queryEmbedding: number[] | null; sharingLevel: string; docKbEnabled: boolean },
): Promise<EvidenceCard[]> {
  if (opts.sharingLevel === 'minimal' || !opts.docKbEnabled) return [];
  const isFullLevel = opts.sharingLevel === 'full';
  try {
    const { data, error } = await supabase.rpc('search_doc_chunks', {
      p_workspace_id: task.workspace_id,
      p_query: opts.queryText,
      p_match_count: isFullLevel ? DOC_RAG_MATCH_COUNT_FULL : DOC_RAG_MATCH_COUNT_STANDARD,
      p_query_embedding: opts.queryEmbedding,
      p_min_similarity: isFullLevel ? 0 : DOC_RAG_MIN_SIMILARITY_STANDARD,
      p_document_id: null,
    });
    if (error) {
      console.error('enrich-task: search_doc_chunks failed', error);
      return [];
    }
    if (!Array.isArray(data) || data.length === 0) return [];
    const docs: RawDoc[] = data.map((c: any) => ({
      chunk_id: String(c.chunk_id ?? ''),
      document_id: String(c.document_id ?? ''),
      filename: String(c.filename ?? ''),
      title: String(c.doc_title ?? c.filename ?? ''),
      section: String(c.section ?? c.meta_headers?.h2 ?? c.meta_headers?.h1 ?? ''),
      content: String(c.content ?? ''),
      score: typeof c.score === 'number' ? c.score : 0,
    })).filter((d: RawDoc) => d.document_id && d.chunk_id);
    return buildDocCards(docs);
  } catch (err) {
    console.error('enrich-task: doc cards failed (degraded mode)', err);
    return [];
  }
}

async function loadMemoryContext(
  supabase: ReturnType<typeof createClient>,
  task: TaskRow,
  embedding: number[] | null,
  sharingLevel: string,
  taskPrefix: string,
): Promise<string | null> {
  if (sharingLevel === 'minimal' || !embedding) return null;
  try {
    const { count, error: countError } = await supabase
      .from('tasks')
      .select('id', { count: 'exact', head: true })
      .eq('workspace_id', task.workspace_id)
      .eq('column', 'done');
    if (countError) {
      console.error('enrich-task: done count failed', countError);
      return null;
    }
    if ((count ?? 0) < 500) return null;
    const { data: memories, error: memError } = await supabase.rpc('match_agent_memory', {
      query_embedding: embedding,
      match_count: MEMORY_MATCH_COUNT,
      min_similarity: MEMORY_MIN_SIMILARITY,
      p_workspace_id: task.workspace_id,
    });
    if (memError) {
      console.error('enrich-task: match_agent_memory failed', memError);
      return null;
    }
    if (!Array.isArray(memories) || memories.length === 0) return null;
    const memIds = memories.map((m: any) => m.task_id).filter(Boolean);
    const refMap = new Map<string, string>();
    if (memIds.length > 0) {
      const { data: refs, error: refsError } = await supabase
        .from('tasks')
        .select('id, task_number')
        .in('id', memIds)
        .eq('workspace_id', task.workspace_id);
      if (refsError) console.error('enrich-task: memory refs failed', refsError);
      for (const r of refs ?? []) {
        if (r.task_number != null) refMap.set(r.id, `${taskPrefix}-${r.task_number}`);
      }
    }
    const entries = memories.map((m: any) => ({
      task_id: refMap.get(m.task_id) ?? m.task_id,
      period: typeof m.period_start === 'string' ? m.period_start.slice(0, 10) : '',
      summary: typeof m.summary_text === 'string' ? m.summary_text : '',
    }));
    return JSON.stringify(entries);
  } catch (err) {
    console.error('enrich-task: memory context failed (degraded mode)', err);
    return null;
  }
}

interface HintContextResult {
  relatedCards: EvidenceCard[];
  relatedFacts: unknown[];
  evidenceCards: EvidenceCard[];
  commentFacts: unknown[] | null;
  subtaskFacts: unknown[] | null;
  historyFacts: Record<string, unknown> | null;
  sprint: { name: string; goal: string | null } | null;
  memoryContext: string | null;
  topicWords: Set<string>;
}

async function loadHintContext(
  supabase: ReturnType<typeof createClient>,
  task: TaskRow,
  opts: {
    apiKey: string;
    sharingLevel: string;
    taskPrefix: string;
    docKbEnabled: boolean;
    embedding: number[] | null;
    linkedIds: Set<string>;
  },
): Promise<HintContextResult> {
  const queryText = `${task.title} ${task.description ?? ''}`.trim();
  const apiKey = opts.apiKey;
  let queryEmbedding: number[] | null = null;
  try {
    queryEmbedding = await generateEmbedding(queryText, apiKey, QUERY_PREFIX);
  } catch (err) {
    console.error('enrich-task: query embedding failed (lexical fallback)', err);
  }
  const [related, comments, subtasks, historyCard, sprint, docCards, memoryContext] = await Promise.all([
    loadRelatedCards(supabase, task, {
      queryEmbedding,
      sharingLevel: opts.sharingLevel,
      taskPrefix: opts.taskPrefix,
      linkedIds: opts.linkedIds,
    }),
    loadCommentCards(supabase, task, opts.sharingLevel),
    loadSubtasks(supabase, task, opts.sharingLevel, opts.taskPrefix),
    loadHistoryCard(supabase, task, opts.sharingLevel),
    loadSprintContext(supabase, task.workspace_id, opts.sharingLevel),
    loadDocCards(supabase, task, {
      queryText,
      queryEmbedding,
      sharingLevel: opts.sharingLevel,
      docKbEnabled: opts.docKbEnabled,
    }),
    loadMemoryContext(supabase, task, opts.embedding, opts.sharingLevel, opts.taskPrefix),
  ]);

  const evidenceCards: EvidenceCard[] = [];
  for (const c of related.evidence) evidenceCards.push(c);
  for (const c of comments) evidenceCards.push(c);
  if (historyCard) evidenceCards.push(historyCard);
  if (subtasks.card) evidenceCards.push(subtasks.card);
  for (const c of docCards) evidenceCards.push(c);

  const commentFacts = comments.map((c) => ({ card_id: c.card_id, ...c.facts }));
  const subtaskFacts = subtasks.items.length > 0 ? subtasks.items : null;
  const historyFacts = historyCard ? (historyCard.facts as Record<string, unknown>) : null;
  const relatedFacts = related.cards.map((c) => c.facts);
  const topicWords = buildTopicWords({
    title: task.title,
    description: task.description,
    relatedTitles: related.cards.map((c) => String(c.facts.title ?? '')),
    subtaskTitles: subtasks.items.map((s: any) => String(s.title ?? '')),
    sprintName: sprint?.name ?? null,
  });

  return {
    relatedCards: related.cards,
    relatedFacts,
    evidenceCards,
    commentFacts: commentFacts.length > 0 ? commentFacts : null,
    subtaskFacts,
    historyFacts,
    sprint,
    memoryContext,
    topicWords,
  };
}

// ═══════════════════════════════════════════════════════
// F03-10: Retry backoff helpers
// ═══════════════════════════════════════════════════════

function getBackoffDelay(attempts: number): number {
  if (attempts === 1) return 0;
  if (attempts === 2) return 60_000;          // 60 s
  if (attempts === 3) return 5 * 60_000;     // 5 min
  return 30 * 60_000;                         // 30 min (четвёртая попытка)
}

function applyJitter(ms: number): number {
  const jitter = Math.floor(Math.random() * ms * 0.1); // ±10%
  return ms + jitter;
}

async function hasOtherPendingCardJob(
  supabase: ReturnType<typeof createClient>,
  task: TaskRow,
  jobId: string,
): Promise<boolean> {
  const { data, error } = await supabase
    .from('enrichment_queue')
    .select('id, payload')
    .eq('workspace_id', task.workspace_id)
    .eq('type', 'card')
    .eq('status', 'pending');
  if (error) {
    console.error('enrich-task: pending check failed', error);
    return false;
  }
  return (data ?? []).some((r: any) => r.id !== jobId && r?.payload?.task_id === task.id);
}

/**
 * Error handling (onitask_ai_.md §2.8): retry до 3 попыток с backoff, затем failed.
 * Учитывает unique-индекс pending card-job: если другой pending уже есть,
 * текущий job закрывается (done) и не остаётся в processing.
 */
async function handleFailure(
  supabase: ReturnType<typeof createClient>,
  task: TaskRow,
  jobId: string,
  err: unknown,
): Promise<void> {
  const { data: existing, error: existingError } = await supabase
    .from('task_enrichments')
    .select('attempts')
    .eq('task_id', task.id)
    .maybeSingle();
  if (existingError) console.error('enrich-task: attempts lookup failed', existingError);
  const attempts = (existing?.attempts ?? 0) + 1;

  if (attempts <= MAX_RETRIES) {
    const finalDelay = applyJitter(getBackoffDelay(attempts));
    console.warn(
      `enrich-task: attempt ${attempts}/${MAX_RETRIES} failed, scheduling retry in ${finalDelay / 1000}s`,
    );

    const { error: attemptsError } = await supabase.from('task_enrichments').upsert({
      task_id: task.id,
      workspace_id: task.workspace_id,
      enrichment_status: 'pending',
      attempts,
      last_attempt_at: new Date().toISOString(),
    }, { onConflict: 'task_id' });
    if (attemptsError) console.error('enrich-task: attempts upsert failed', attemptsError);

    if (await hasOtherPendingCardJob(supabase, task, jobId)) {
      console.warn('enrich-task: retry superseded by existing pending job');
      await markJobDone(supabase, jobId);
      return;
    }

    const { data: requeued, error: requeueError } = await supabase
      .from('enrichment_queue')
      .update({
        status: 'pending',
        locked_at: null,
        scheduled_at: new Date(Date.now() + finalDelay).toISOString(),
      })
      .eq('id', jobId)
      .eq('status', 'processing')
      .select('id');
    if (requeueError) {
      console.error('enrich-task: requeue failed', requeueError);
      if (requeueError.code === '23505') {
        await markJobDone(supabase, jobId);
      } else {
        await setJobStatus(supabase, jobId, { status: 'failed', processed_at: new Date().toISOString() });
      }
    } else if (!requeued || requeued.length === 0) {
      console.warn('enrich-task: requeue affected 0 rows (job no longer processing)');
    }
  } else {
    console.error(`enrich-task: all ${MAX_RETRIES} attempts exhausted for task ${task.id}`);
    const { error: failUpsertError } = await supabase.from('task_enrichments').upsert({
      task_id: task.id,
      workspace_id: task.workspace_id,
      enrichment_status: 'failed',
      enrichment_notes: err instanceof Error ? err.message : 'LLM call failed',
      failed_at: new Date().toISOString(),
      attempts,
      last_attempt_at: new Date().toISOString(),
    }, { onConflict: 'task_id' });
    if (failUpsertError) console.error('enrich-task: failed upsert failed', failUpsertError);
    await setJobStatus(supabase, jobId, { status: 'failed', processed_at: new Date().toISOString() });
    await realtimePush(supabase, task.workspace_id, {
      type: 'enrichment_failed',
      task_id: task.id,
    });
  }
}

// ═══════════════════════════════════════════════════════
// Main Handler
// ═══════════════════════════════════════════════════════

/**
 * Обработка одного card-job. Возвращает Response как раньше (для батча
 * результат распаковывается в агрегированный ответ); семантика и все guard'ы
 * ai_hint v2 сохранены.
 */
async function processCardJob(
  supabase: ReturnType<typeof createClient>,
  job: EnrichmentJob,
  neuralDeepKey: string,
): Promise<Response> {
  try {
    const { dataUuid, wrapData } = createDataWrapper();
    const taskId = job.payload?.task_id;
    if (!taskId) {
      await setJobStatus(supabase, job.id, { status: 'failed', processed_at: new Date().toISOString() });
      return new Response(
        JSON.stringify({ error: 'missing_task_id' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }

    // ── 3. Load task ────────────────────────────────────────
    const { data: task, error: taskError } = await supabase
      .from('tasks')
      .select('id, workspace_id, title, description, column, is_inbox, parent_task_id, enrichment_strategy, needs_human, assigned_to, sprint_id, task_number, version, updated_at, cognitive_weight, embedding, embedding_hash, metadata')
      .eq('id', taskId)
      .single() as { data: TaskRow | null; error: any };

    if (taskError || !task) {
      console.error('enrich-task: task not found', taskError);
      await setJobStatus(supabase, job.id, { status: 'failed', processed_at: new Date().toISOString() });
      return new Response(
        JSON.stringify({ error: 'task_not_found' }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      );
    }

    // ── 3a. Guards: ineligible state / strategy / agent assignee ──
    const strategy = task.enrichment_strategy === 'light'
      ? 'light'
      : (task.enrichment_strategy === 'skip' ? 'skip' : 'standard');
    if (task.column === 'done' || task.parent_task_id || task.is_inbox === true) {
      await markJobDone(supabase, job.id);
      return new Response(
        JSON.stringify({ message: 'skipped: ineligible', task_id: taskId }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (strategy === 'skip') {
      await markJobDone(supabase, job.id);
      return new Response(
        JSON.stringify({ message: 'skipped: enrichment_strategy=skip', task_id: taskId }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    const audienceInfo = await loadAudience(supabase, task);
    if (audienceInfo.workerType === 'agent') {
      await markJobDone(supabase, job.id);
      return new Response(
        JSON.stringify({ message: 'skipped: assignee_agent', task_id: taskId }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    const mode: 'light' | 'standard' = strategy === 'light' ? 'light' : 'standard';

    // ── 4. Load workspace settings ──────────────────────────
    const { data: settings, error: settingsError } = await supabase
      .from('workspace_settings')
      .select('workspace_context, data_sharing_level, story_points_config, doc_kb_config')
      .eq('workspace_id', task.workspace_id)
      .single() as { data: WorkspaceSettings | null; error: any };

    if (settingsError) {
      console.error('enrich-task: settings not found', settingsError);
      await setJobStatus(supabase, job.id, { status: 'failed', processed_at: new Date().toISOString() });
      return new Response(
        JSON.stringify({ error: 'settings_not_found' }),
        { status: 500, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const sharingLevel = settings?.data_sharing_level ?? 'standard';
    const storyPointCalibration = buildStoryPointCalibrationBlock(settings?.story_points_config);
    const docKbEnabled = settings?.doc_kb_config?.enabled === true;

    // ── 4a. task_prefix for full_id resolution ──
    const { data: workspaceRow, error: workspaceError } = await supabase
      .from('workspaces')
      .select('task_prefix')
      .eq('id', task.workspace_id)
      .single();
    if (workspaceError) console.error('enrich-task: workspace prefix lookup failed', workspaceError);
    const taskPrefix = workspaceRow?.task_prefix ?? '???';
    const taskFullId = task.task_number != null ? `${taskPrefix}-${task.task_number}` : null;

    // ── 5. Embedding с кэшированием (F03-03, ai_.md §2.2 шаг 2) ──
    // light (политика agent-created, миграция 228): RAG/hint/SP не нужны —
    // embedding не считаем и не сохраняем; contentHash остаётся для guard шага 9.
    const contentHash = await computeContentHash(task.title, task.description);
    let embedding: number[] | null = null;
    let cacheHit = false;

    if (mode === 'standard') {
      if (task.embedding_hash === contentHash && task.embedding) {
        embedding = task.embedding;
        cacheHit = true;
      } else {
        const queryText = `${task.title} ${task.description ?? ''}`.trim();
        try {
          embedding = await generateEmbedding(queryText, neuralDeepKey, PASSAGE_PREFIX);
        } catch (err) {
          console.error('enrich-task: embedding failed (degraded)', err);
          embedding = null;
        }
        if (embedding) {
          const embApply = await supabase.rpc('apply_task_embedding', {
            p_task_id: task.id,
            p_expected_version: task.version,
            p_embedding: embedding,
            p_embedding_hash: contentHash,
            p_embedding_updated_at: new Date().toISOString(),
          });
          if (embApply.error) {
            console.error('enrich-task: apply_task_embedding failed', embApply.error);
          } else if ((embApply.data as { applied?: boolean } | null)?.applied !== true) {
            console.warn('enrich-task: embedding not applied (stale)', JSON.stringify(embApply.data));
          }
        }
      }
    }

    // ── 6. Hint context (standard) / light без RAG и карточек ──
    let ctx: HintContextResult | null = null;
    if (mode === 'standard') {
      const linkedIds = await loadLinkedTaskIds(supabase, task);
      ctx = await loadHintContext(supabase, task, {
        apiKey: neuralDeepKey,
        sharingLevel,
        taskPrefix,
        docKbEnabled,
        embedding,
        linkedIds,
      });
    }
    const evidenceCards: EvidenceCard[] = ctx?.evidenceCards ?? [];
    const evidenceHash = await sha256Hex(stableCardsJson(evidenceCards));
    const topicWords = ctx?.topicWords ?? buildTopicWords({ title: task.title, description: task.description });
    const overscoped = isOverscoped(task);

    // ── 7. Build messages v2 ────────────────────────────────
    const messages = buildEnrichmentMessages({
      dataUuid,
      wrapData,
      task: {
        full_id: taskFullId,
        title: task.title,
        description: task.description,
        column: task.column,
        needs_human: task.needs_human === true,
        is_overscoped_heuristic: overscoped,
      },
      audience: audienceInfo.audience,
      workspaceContext: settings?.workspace_context ?? null,
      sprint: ctx?.sprint ?? null,
      related: ctx?.relatedFacts ?? null,
      comments: ctx?.commentFacts ?? null,
      subtasks: ctx?.subtaskFacts ?? null,
      history: ctx?.historyFacts ?? null,
      evidenceCards: evidenceCards.map((c) => ({ card_id: c.card_id, facts: c.facts })),
      storyPointCalibration,
      memoryContext: ctx?.memoryContext ?? null,
      allowHint: mode === 'standard' && evidenceCards.length > 0,
    });

    // ── 8. Call NeuralDeep (JSON mode) ──────────────────────
    let result: EnrichmentResult;
    try {
      result = await callNeuralDeep(messages, neuralDeepKey);
    } catch (err) {
      console.error('enrich-task: LLM call failed', err);
      await handleFailure(supabase, task, job.id, err);
      return new Response(
        JSON.stringify({ error: 'llm_call_failed' }),
        { status: 500, headers: { 'Content-Type': 'application/json' } },
      );
    }

    // ── 9. Content-hash + state guard (вместо updated_at) ───
    const { data: current, error: currentError } = await supabase
      .from('tasks')
      .select('title, description, column, is_inbox, parent_task_id, enrichment_strategy, version, sprint_id, task_number')
      .eq('id', taskId)
      .single() as { data: CurrentTaskState | null; error: any };

    if (currentError || !current) {
      console.warn('enrich-task: task disappeared during enrichment', currentError);
      await markJobDone(supabase, job.id);
      return new Response(
        JSON.stringify({ message: 'skipped: task_missing' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const currentHash = await computeContentHash(current.title, current.description);
    const currentStrategy = current.enrichment_strategy === 'light'
      ? 'light'
      : (current.enrichment_strategy === 'skip' ? 'skip' : 'standard');
    if (
      currentHash !== contentHash ||
      current.column === 'done' ||
      current.parent_task_id ||
      current.is_inbox === true ||
      currentStrategy !== mode
    ) {
      await markJobDone(supabase, job.id);
      return new Response(
        JSON.stringify({ message: 'stale: task changed during enrichment' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    // ── 10. Hint selector + anomaly gate ────────────────────
    const { data: prevEnrichment, error: prevError } = await supabase
      .from('task_enrichments')
      .select('story_points, ai_hint, evidence_hash')
      .eq('task_id', taskId)
      .maybeSingle();
    if (prevError) console.error('enrich-task: previous enrichment lookup failed', prevError);
    const prevStoryPoints = prevEnrichment?.story_points ?? null;

    const selection = evaluateHintOptions({
      strategy: mode,
      cards: evidenceCards,
      rawOptions: result.hint_options,
      title: task.title,
      description: task.description,
      topicWords,
      contextText: messages.user,
      currentHint: prevEnrichment?.ai_hint ?? null,
      currentEvidenceHash: prevEnrichment?.evidence_hash ?? null,
      evidenceHash,
    });

    const anomaly = gateAnomaly(result.anomaly ?? null, evidenceCards);

    // ── 11. Update tasks.cognitive_weight (version-neutral RPC) ──
    const { data: applyData, error: taskUpdateError } = await supabase.rpc('apply_task_enrichment', {
      p_task_id: taskId,
      p_expected_version: current.version,
      p_cognitive_weight: result.cognitive_weight,
    });
    if (taskUpdateError) {
      console.error('enrich-task: apply_task_enrichment failed', taskUpdateError);
      await handleFailure(supabase, task, job.id, taskUpdateError);
      return new Response(
        JSON.stringify({ error: 'task_update_failed' }),
        { status: 500, headers: { 'Content-Type': 'application/json' } },
      );
    }
    const applyResult = (applyData ?? null) as { applied?: boolean; error?: string } | null;
    if (applyResult?.error === 'invalid_cognitive_weight') {
      console.error('enrich-task: invalid cognitive_weight from model', result.cognitive_weight);
      await handleFailure(supabase, task, job.id, new Error('invalid_cognitive_weight'));
      return new Response(
        JSON.stringify({ error: 'task_update_failed' }),
        { status: 500, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (!applyResult?.applied) {
      console.warn('enrich-task: cognitive_weight not applied (stale)', JSON.stringify(applyData));
    }

    // ── 12. Upsert task_enrichments (onConflict обязателен) ──
    const writtenStoryPoints = mode === 'light' ? null : (result.story_points ?? null);
    const upsertPayload = {
      task_id: taskId,
      workspace_id: task.workspace_id,
      cognitive_weight: result.cognitive_weight,
      story_points: writtenStoryPoints,
      sp_estimation_type: mode === 'light' ? null : (settings?.story_points_config?.estimation_type ?? null),
      ai_hint: selection.ai_hint,
      hint_sources: selection.hint_sources,
      hint_evidence_card: selection.hint_evidence_card,
      hint_truncated: selection.hint_truncated,
      hint_null_reason: selection.hint_null_reason,
      hint_options_count: selection.hint_options_count,
      option_fallback: selection.option_fallback,
      prompt_version: HINT_PROMPT_VERSION,
      task_version: current.version,
      evidence_hash: evidenceHash,
      anomaly,
      suggested_tags: result.suggested_tags,
      enrichment_status: 'done',
      model_used: cacheHit ? 'cached' : MODEL,
      enriched_at: new Date().toISOString(),
      attempts: 0,
      failed_at: null,
      enrichment_notes: null,
    };
    const { error: upsertError } = await supabase
      .from('task_enrichments')
      .upsert(upsertPayload, { onConflict: 'task_id' });

    if (upsertError) {
      console.error('enrich-task: task_enrichments upsert failed', upsertError);
      await handleFailure(supabase, task, job.id, upsertError);
      return new Response(
        JSON.stringify({ error: 'enrichment_upsert_failed', detail: upsertError.message }),
        { status: 500, headers: { 'Content-Type': 'application/json' } },
      );
    }

    // ── 13. Realtime push + job done + metrics ──────────────
    const sprintId = current.sprint_id ?? null;
    const spChanged = sprintId !== null && prevStoryPoints !== writtenStoryPoints;
    const fullId = taskPrefix && current.task_number != null
      ? `${taskPrefix}-${current.task_number}`
      : taskId;

    await realtimePush(supabase, task.workspace_id, {
      type: 'enrichment_done',
      task_id: taskId,
      full_id: fullId,
      sprint_id: sprintId,
      story_points_changed: spChanged,
    });

    await markJobDone(supabase, job.id);

    const hintMetrics = {
      hint_len: selection.ai_hint ? selection.ai_hint.length : null,
      hint_null: selection.ai_hint === null,
      hint_null_reason: selection.hint_null_reason,
      hint_truncated: selection.hint_truncated,
      hint_evidence_card: selection.hint_evidence_card,
      hint_options_count: selection.hint_options_count,
      option_fallback: selection.option_fallback,
      grounding_fail: selection.metrics.grounding_fail,
      echo_reject: selection.metrics.echo_reject,
      standalone_fail: selection.metrics.standalone_fail,
      rejected_evidence: selection.metrics.rejected_evidence,
      rejected_length: selection.metrics.rejected_length,
      rejected_empty: selection.metrics.rejected_empty,
    };
    console.log('enrich-task: hint metrics', JSON.stringify({ task_id: taskId, mode, ...hintMetrics }));

    return new Response(
      JSON.stringify({
        message: 'Task enriched successfully',
        task_id: taskId,
        mode,
        cognitive_weight: result.cognitive_weight,
        cache_hit: cacheHit,
        prompt_version: HINT_PROMPT_VERSION,
        ...hintMetrics,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  } catch (err) {
    console.error('enrich-task: unexpected job error', job.id, err);
    await setJobStatus(supabase, job.id, { status: 'failed', processed_at: new Date().toISOString() });
    return new Response(
      JSON.stringify({ error: 'internal_error', message: err instanceof Error ? err.message : 'Unknown error' }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }
}

serve(async (req: Request) => {
  if (!(await isAuthorized(req))) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  try {
    const supabaseUrl = Deno.env.get('SB_URL') || '';
    const supabaseKey = Deno.env.get('SB_SERVICE_ROLE_KEY') || '';
    const neuralDeepKey = Deno.env.get('NEURALDEEP_KEY') || '';

    if (!neuralDeepKey) {
      return new Response(
        JSON.stringify({ error: 'NEURALDEEP_KEY not configured' }),
        { status: 500, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const supabase = createClient(supabaseUrl, supabaseKey);

    // ── 2. Batch-claim: RPC с FOR UPDATE SKIP LOCKED, priority DESC и round-robin ──
    const { data: claimedJobs, error: claimError } = await supabase.rpc('claim_next_card_jobs', {
      p_limit: BATCH_CLAIM_LIMIT,
      p_lease_seconds: BATCH_LEASE_SECONDS,
    });
    if (claimError) {
      console.error('enrich-task: claim_next_card_jobs failed', claimError);
      return new Response(
        JSON.stringify({ error: 'claim_failed' }),
        { status: 500, headers: { 'Content-Type': 'application/json' } },
      );
    }
    const jobs: EnrichmentJob[] = Array.isArray(claimedJobs) ? claimedJobs as EnrichmentJob[] : [];
    if (jobs.length === 0) {
      return new Response(
        JSON.stringify({ message: 'No pending card jobs', claimed: 0, processed: 0 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const startedAt = Date.now();
    const results: Array<Record<string, unknown>> = [];
    let nextIndex = 0;
    for (; nextIndex < jobs.length; nextIndex++) {
      // Не начинаем новый job, если бюджет пачки почти исчерпан: оставшиеся
      // вернём в pending через release_card_jobs (не оставляем в processing).
      if (nextIndex > 0 && Date.now() - startedAt >= JOB_START_CUTOFF_MS) break;
      const job = jobs[nextIndex];
      try {
        const response = await processCardJob(supabase, job, neuralDeepKey);
        let body: unknown = null;
        try {
          body = await response.json();
        } catch {
          body = null;
        }
        results.push({
          job_id: job.id,
          http_status: response.status,
          ...(body && typeof body === 'object' && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : { body }),
        });
      } catch (err) {
        console.error('enrich-task: job threw unexpectedly', job.id, err);
        await setJobStatus(supabase, job.id, { status: 'failed', processed_at: new Date().toISOString() });
        results.push({ job_id: job.id, http_status: 500, error: 'unexpected_error' });
      }
    }

    const remainingIds = jobs.slice(nextIndex).map((job) => job.id);
    let released = 0;
    if (remainingIds.length > 0) {
      const { data: releaseData, error: releaseError } = await supabase.rpc('release_card_jobs', {
        p_ids: remainingIds,
      });
      if (releaseError) {
        console.error('enrich-task: release_card_jobs failed', releaseError);
      } else {
        released = typeof releaseData === 'number' ? releaseData : remainingIds.length;
      }
    }

    const durationMs = Date.now() - startedAt;
    const okCount = results.filter((r) => r.http_status === 200).length;
    const errorCount = results.length - okCount;
    console.log('enrich-task: batch done', JSON.stringify({
      claimed: jobs.length,
      processed: results.length,
      released,
      ok: okCount,
      errors: errorCount,
      duration_ms: durationMs,
    }));

    return new Response(
      JSON.stringify({
        message: 'Card batch processed',
        claimed: jobs.length,
        processed: results.length,
        ok: okCount,
        errors: errorCount,
        released,
        duration_ms: durationMs,
        results,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  } catch (err) {
    console.error('enrich-task: unexpected error', err);
    return new Response(
      JSON.stringify({ error: 'internal_error', message: err instanceof Error ? err.message : 'Unknown error' }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }
});
