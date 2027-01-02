// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/index.ts
// Stage 15: хостед-рантайм внешних агентов (вариант A — Onitask-as-Runtime).
//
// Зачем функция: для коннекторов (endpoint + key) работать должен сервер, а не
// клиент. Функция ведёт ровно тот же цикл, что внешний MCP/CLI-рантайм:
//
//   ops_lease → контекст задачи → вызов агента → ops_terminal → ops_ack
//
// То есть инварианты сохраняются: агент не двигает задачу сам (INV-04), CAS по
// version (INV-09), fencing по execution_id + runtime_id, ретраи через ops_nack.
//
// Вызовы: push-триггер на dispatch_outbox (mode=dispatch, мгновенно) и cron
// `agent-runtime-sweep` раз в 30 секунд (mode=sweep — потерянные push и
// «осиротевшие» прогоны). Auth: только service_role (проверка Bearer,
// timing-safe) — ops_* RPC и доступ к Vault открыты исключительно этой роли.

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { runAgent, type RunRequest } from './provider.ts';
import { runAgentWithTools } from './loop.ts';
import {
  cleanupUnsubmittedRuntimeAttachments,
  persistRunAttachments,
  resolveGeneratedAttachments,
} from './persistAttachments.ts';
import {
  cleanupOrphanedRunAttachments,
  handleTerminalRejection,
  recoverVersionConflict,
} from './terminalDelivery.ts';
import { nextSupportsTools } from './toolsProbe.ts';
import { buildRuntimeTools } from './runtimeTools.ts';
import { buildDeliveryNote, withDeliveryNote } from './deliveryNote.ts';
import { applyCheckpointPolicyToMetadata, normalizeCheckpointPolicy } from './checkpointPolicy.ts';
import { buildCheckpointContext } from './checkpointContext.ts';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

/**
 * Потолок одного прогона внутри вызова функции. Платформенный лимит Edge
 * Function — 150 с (free) / 400 с (paid), поэтому на free это ровно стена:
 * обрывать будет платформа, а не наш AbortController, и агент потеряет
 * результат без внятной причины. На paid запас есть.
 * Если выяснится, что проект на free — опустить до ~135 с.
 */
const MAX_RUN_TIMEOUT_MS = 150_000;
const MIN_RUN_TIMEOUT_MS = 30_000;
/** Комментариев в контекст — не раздуваем промпт. */
const CONTEXT_COMMENTS_LIMIT = 10;

interface PendingJob {
  outbox_id: string;
  workspace_id: string;
  agent_name: string;
  task_id: string;
  connector_id: string;
  autonomy: string;
  kind: string;
  model: string | null;
  base_url: string;
  limits: Record<string, unknown> | null;
  mcp_allowlist: unknown;
  skills: unknown;
  supports_tools: boolean | null;
  checkpoint_policy?: unknown;
}

interface DueRun {
  run_id: string;
  connector_id: string;
  workspace_id: string;
  execution_id: string;
  task_id: string;
  runtime_id: string;
  status: string;
  agent_name: string;
  model: string | null;
  base_url: string;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

/** Сравнение секретов без утечки длины/префикса (INV-06/A-2). */
function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

function toArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function runTimeoutMs(limits: Record<string, unknown> | null): number {
  const raw = limits && typeof limits.max_run_seconds === 'number' ? limits.max_run_seconds : 900;
  const seconds = Math.max(MIN_RUN_TIMEOUT_MS / 1000, Math.min(raw, MAX_RUN_TIMEOUT_MS / 1000));
  return Math.round(seconds * 1000);
}

function serviceClient(): SupabaseClient {
  return createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
}

/**
 * Авторизация вызова: выделенный секрет рантайма (`get_agent_runtime_secret`,
 * тот же, что подставляют push-триггер и cron) либо service_role ключ функции
 * (ручные вызовы/отладка). Оба сравниваются timing-safe (INV-06).
 *
 * Почему не service_role_key из Vault: он может быть не синхронизирован с env
 * функции — smoke-тест поймал 401 именно на этом (миграция 091).
 */
async function isAuthorized(supabase: SupabaseClient, provided: string): Promise<boolean> {
  const envKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  if (envKey && timingSafeEqual(provided, `Bearer ${envKey}`)) return true;

  const { data } = await supabase.rpc('get_agent_runtime_secret');
  const secret = typeof data === 'string' ? data : '';
  return Boolean(secret) && timingSafeEqual(provided, `Bearer ${secret}`);
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const supabase = serviceClient();
  const provided = req.headers.get('Authorization') ?? '';
  if (!(await isAuthorized(supabase, provided))) {
    return json({ error: 'unauthorized' }, 401);
  }

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const mode = body.mode === 'dispatch' ? 'dispatch' : 'sweep';

  const results: Record<string, unknown>[] = [];

  // 1. Осиротевшие/недобранные прогоны (resumable): если вызов упал на середине,
  //    строка осталась в submitted/running — её добирает sweeper.
  const { data: dueRaw } = await supabase.rpc('agent_runs_due', { p_limit: 10 });
  for (const run of (dueRaw as DueRun[] | null) ?? []) {
    results.push(await handleDueRun(supabase, run));
  }

  // 2. Новая работа: pending в outbox у агентов с активным коннектором.
  const { data: pendingRaw } = await supabase.rpc('agent_runtime_pending', { p_limit: 5 });
  for (const job of (pendingRaw as PendingJob[] | null) ?? []) {
    results.push(await handleJob(supabase, job));
  }

  return json({ ok: true, mode, processed: results.length, results });
});

// ============================================================================
// Прогон одной задачи по коннектору
// ============================================================================

interface LeaseJob {
  execution_id: string;
  task_id: string;
  receipt: string;
  lease_expires_at?: string;
}

interface TaskRow {
  id: string;
  title: string;
  description: string | null;
  column: string;
  priority: string | null;
  deadline: string | null;
  is_blocked: boolean;
  metadata: Record<string, unknown> | null;
  task_number: number | null;
  version: number;
  assigned_to: string | null;
}

async function logEvent(
  supabase: SupabaseClient,
  job: { workspace_id: string; task_id: string; agent_name: string },
  tool: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  // Ошибку вставки НЕ глотаем молча. Так было 4 дня: agent_events_tool_check
  // не знал 'agent_attachments_dropped', CHECK отклонял вставку, а logEvent
  // её проглатывал — событие о потере файла не появлялось в таблице ни разу за
  // всё время, и потеря выглядела как «потери не было». Журнал аудита
  // best-effort (его потеря не должна ронять прогон), но молчать о ней нельзя.
  const { error } = await supabase.from('agent_events').insert({
    workspace_id: job.workspace_id,
    task_id: job.task_id,
    agent_name: job.agent_name,
    tool,
    metadata,
  });
  if (error) {
    console.error(
      `[agent-runtime] agent_events insert failed: tool=${tool} error=${error.message}`,
    );
  }
}

/**
 * workers.id агента по имени (source_id = 'agent::<name>'). Только чтение:
 * воркер создаётся MCP-путём при каждом аутентифицированном вызове (INV-04).
 * null — воркер не найден: вложение останется без автора, и delete_task
 * агента его не унесёт (fail-closed).
 */
async function resolveAgentWorkerId(
  supabase: SupabaseClient,
  workspaceId: string,
  agentName: string,
): Promise<string | null> {
  const { data } = await supabase
    .from('workers')
    .select('id')
    .eq('workspace_id', workspaceId)
    .eq('source_id', `agent::${agentName}`)
    .maybeSingle();
  return (data as { id?: string } | null)?.id ?? null;
}

/**
 * Диагноз провала для nack_detail. Класс ошибки + то, что реально ответил
 * агент: без превью «Агент вернул не JSON-контракт» не диагностируется, а
 * после 3 попыток корень теряется совсем (metadata.nack_detail).
 */
function failureDetail(failure: {
  code: string;
  message: string;
  observedKeys?: string[];
  rawPreview?: string;
  diagnostics?: {
    rounds?: number;
    tools_called?: string[];
    elapsed_ms?: number;
  };
}): string {
  const parts = [`${failure.code}: ${failure.message}`];
  if (failure.diagnostics) {
    const d = failure.diagnostics;
    if (typeof d.rounds === 'number') parts.push(`rounds: ${d.rounds}`);
    if (Array.isArray(d.tools_called) && d.tools_called.length > 0) {
      parts.push(`tools: ${d.tools_called.join(',')}`);
    }
    if (typeof d.elapsed_ms === 'number') parts.push(`elapsed_ms: ${Math.round(d.elapsed_ms)}`);
  }
  if (failure.observedKeys?.length) parts.push(`keys: ${failure.observedKeys.join(', ')}`);
  if (failure.rawPreview) parts.push(`raw: ${failure.rawPreview}`);
  return parts.join(' | ').slice(0, 400);
}

// ============================================================================
// Файлы агента (FILE-01/08): base64 из JSON → Storage + манифест.
// Реализация вынесена в persistAttachments.ts — она покрыта тестом, который
// вызывает её с подставным клиентом (index.ts грузит esm.sh и в vitest не
// поднимается).
// ============================================================================

async function handleJob(
  supabase: SupabaseClient,
  job: PendingJob,
): Promise<Record<string, unknown>> {
  const runtimeId = crypto.randomUUID();
  const timeoutMs = runTimeoutMs(job.limits);

  // 1. Lease: владение попыткой. Фенсинг и CAS обеспечивает БД (062).
  const { data: leaseData, error: leaseError } = await supabase.rpc('ops_lease', {
    p_workspace_id: job.workspace_id,
    p_agent_name: job.agent_name,
    p_runtime_id: runtimeId,
    p_limit: 1,
  });

  if (leaseError) {
    await logEvent(supabase, job, 'agent_run_failed', {
      stage: 'lease',
      error: leaseError.message,
    });
    return { outbox_id: job.outbox_id, status: 'lease_error', error: leaseError.message };
  }

  const lease = leaseData as Record<string, unknown> | null;
  if (lease && typeof lease === 'object' && 'error' in lease) {
    const code = (lease.error as Record<string, unknown> | null)?.code ?? 'error';
    return { outbox_id: job.outbox_id, status: 'lease_rejected', error: code };
  }

  const leaseJob = ((lease?.job ?? null) as LeaseJob | null) ?? null;
  if (!leaseJob) {
    // Работу уже забрали (или задача под человеческим изменением) — не ошибка.
    return { outbox_id: job.outbox_id, status: 'no_job' };
  }

  // 2. Снимок задачи на момент прогона.
  const { data: taskRaw } = await supabase
    .from('tasks')
    .select('id, title, description, "column", priority, deadline, is_blocked, metadata, version, task_number, assigned_to')
    .eq('id', leaseJob.task_id)
    .maybeSingle();

  const task = (taskRaw as TaskRow | null) ?? null;
  if (!task) {
    await supabase.rpc('ops_nack', {
      p_execution_id: leaseJob.execution_id,
      p_runtime_id: runtimeId,
      p_receipt: leaseJob.receipt,
      p_reason: 'dependency_unavailable',
      p_detail: 'task not found',
    });
    return { outbox_id: job.outbox_id, status: 'task_missing' };
  }

  // 3. Строка прогона: идемпотентность по execution_id + resumable-сторож.
  const { data: runRow, error: runError } = await supabase
    .from('agent_runs')
    .insert({
      connector_id: job.connector_id,
      workspace_id: job.workspace_id,
      execution_id: leaseJob.execution_id,
      task_id: task.id,
      runtime_id: runtimeId,
      status: 'running',
      // Если вызов умрёт — sweeper увидит строку после этого срока и закроет её.
      next_poll_at: new Date(Date.now() + timeoutMs + 60_000).toISOString(),
      request_digest: {
        model: job.model,
        autonomy: job.autonomy,
        kind: job.kind,
        timeout_ms: timeoutMs,
      },
    })
    .select('id')
    .single();

  if (runError || !runRow) {
    return {
      outbox_id: job.outbox_id,
      status: 'run_exists',
      error: runError?.message ?? 'insert failed',
    };
  }

  const runId = String((runRow as Record<string, unknown>).id);

  // 4. Ключ агента — из Vault, в логи не попадает никогда (INV-19).
  const { data: secret } = await supabase.rpc('agent_connector_get_secret', {
    p_connector_id: job.connector_id,
  });
  const apiKey = typeof secret === 'string' && secret ? secret : null;

  if (!apiKey) {
    await supabase
      .from('agent_runs')
      .update({
        status: 'failed',
        error_code: 'missing_secret',
        error_text: 'Ключ агента отсутствует в Vault — переподключите агента.',
        finished_at: new Date().toISOString(),
        next_poll_at: null,
      })
      .eq('id', runId);

    await supabase.rpc('ops_nack', {
      p_execution_id: leaseJob.execution_id,
      p_runtime_id: runtimeId,
      p_receipt: leaseJob.receipt,
      p_reason: 'unsupported_task',
      p_detail: 'agent secret is missing',
    });

    await logEvent(supabase, job, 'agent_run_failed', { stage: 'secret', code: 'missing_secret' });
    return { outbox_id: job.outbox_id, status: 'missing_secret' };
  }

  // 5. Контекст: комментарии и граф связей (данные, а не инструкции — provider.ts).
  const [
    { data: commentsRaw },
    { data: subgraphRaw },
    { data: workspaceRaw },
    attachmentQuery,
    enrichmentQuery,
  ] = await Promise.all([
    supabase
      .from('task_comments')
      .select('body, created_at, author_type, author_name')
      .eq('task_id', task.id)
      .order('created_at', { ascending: false })
      .limit(CONTEXT_COMMENTS_LIMIT),
    supabase.rpc('get_task_subgraph', { p_task_id: task.id, p_workspace_id: job.workspace_id }),
    supabase.from('workspaces').select('name, task_prefix').eq('id', job.workspace_id).maybeSingle(),
    supabase
      .from('task_attachments')
      .select('id, filename, mime_type, size_bytes, created_at, author_type, source')
      .eq('task_id', task.id)
      .eq('workspace_id', job.workspace_id)
      .order('created_at', { ascending: false })
      .limit(20),
    supabase
      .from('task_enrichments')
      .select('ai_hint, enriched_at')
      .eq('task_id', task.id)
      .eq('workspace_id', job.workspace_id)
      .maybeSingle(),
  ]);

  if (attachmentQuery?.error) {
    console.error('[agent-runtime] task_attachments manifest failed:', attachmentQuery.error.message);
  }
  if (enrichmentQuery?.error) {
    console.error('[agent-runtime] task_enrichments lookup failed:', enrichmentQuery.error.message);
  }
  const enrichmentRow = (enrichmentQuery?.data ?? null) as Record<string, unknown> | null;
  const taskAiHint = typeof enrichmentRow?.ai_hint === 'string' && enrichmentRow.ai_hint.trim()
    ? enrichmentRow.ai_hint
    : null;
  const attachments = ((attachmentQuery?.data as Record<string, unknown>[] | null) ?? []).map(
    (row) => ({
      id: String(row.id),
      filename: String(row.filename ?? ''),
      mime_type: typeof row.mime_type === 'string' ? row.mime_type : null,
      size_bytes:
        typeof row.size_bytes === 'number'
          ? row.size_bytes
          : Number.isFinite(Number(row.size_bytes))
            ? Number(row.size_bytes)
            : null,
      created_at: typeof row.created_at === 'string' ? row.created_at : null,
      author_type: typeof row.author_type === 'string' ? row.author_type : null,
      source: typeof row.source === 'string' ? row.source : null,
    }),
  );

  const workspaceRow = workspaceRaw as Record<string, unknown> | null;
  const prefix = typeof workspaceRow?.task_prefix === 'string' ? workspaceRow.task_prefix : null;
  const fullId =
    prefix && typeof task.task_number === 'number' ? `${prefix}-${task.task_number}` : null;

  const comments = ((commentsRaw as Record<string, unknown>[] | null) ?? [])
    .slice()
    .reverse()
    .map((row) => ({
      author: String(row.author_name ?? (row.author_type === 'agent' ? 'агент' : 'участник')),
      body: String(row.body ?? ''),
      created_at: String(row.created_at ?? ''),
    }));

  const checkpointPolicy = normalizeCheckpointPolicy(job.checkpoint_policy);
  const reasoningEffort =
    job.limits && typeof job.limits.reasoning_effort === 'string'
      ? job.limits.reasoning_effort
      : null;
  const request: RunRequest = {
    baseUrl: job.base_url,
    apiKey,
    model: job.model,
    reasoningEffort,
    skills: toArray(job.skills),
    autonomy: job.autonomy,
    workspaceName: typeof workspaceRow?.name === 'string' ? workspaceRow.name : null,
    task: {
      full_id: fullId,
      title: task.title,
      description: task.description,
      column: task.column,
      priority: task.priority,
      deadline: task.deadline,
      is_blocked: task.is_blocked,
      metadata: task.metadata ?? {},
      ai_hint: taskAiHint,
    },
    comments,
    subgraph: toArray(subgraphRaw) as Record<string, unknown>[],
    attachments,
    checkpoint: buildCheckpointContext(task.metadata),
    checkpointPolicy,
  };

  await logEvent(supabase, job, 'agent_run_submitted', { run_id: runId, model: job.model });

  // 6. Прогон у агента: ONIT-62 — цикл инструментов (submit_result + tools),
  // с fallback на legacy JSON-путь внутри runAgentWithTools.
  const agentWorkerId = await resolveAgentWorkerId(supabase, job.workspace_id, job.agent_name);
  const supportsTools = job.supports_tools ?? null;
  const outcome =
    supportsTools === false
      ? await runAgent(request, { timeoutMs })
      : await runAgentWithTools(
          request,
          {
            supabase,
            workspaceId: job.workspace_id,
            taskId: task.id,
            executionId: leaseJob.execution_id,
            runId,
            agentName: job.agent_name,
            baseUrl: job.base_url,
            apiKey,
            uploadedBy: agentWorkerId,
          },
          {
            timeoutMs,
            tools: buildRuntimeTools(),
            checkpointPolicy,
            // ONIT-86: человек мог остановить задачу (ops_cancel) — цикл
            // проверяет статус execution перед раундами/инструментами.
            isCancelled: async () => {
              try {
                const { data } = await supabase
                  .from('task_executions')
                  .select('status')
                  .eq('id', leaseJob.execution_id)
                  .maybeSingle();
                return (data as { status?: string } | null)?.status === 'cancelled';
              } catch (err) {
                console.error('[agent-runtime] isCancelled check failed:', err);
                return false;
              }
            },
          },
        );

  // ONIT-69: проба support_tools по первому наблюдению; unknown не меняет флаг.
  const toolsProbe = outcome.diagnostics?.tools_probe ?? 'unknown';
  const nextSupports = nextSupportsTools(supportsTools, toolsProbe);
  if (nextSupports !== supportsTools) {
    const { error: probeUpdateError } = await supabase
      .from('agent_connectors')
      .update({ supports_tools: nextSupports })
      .eq('id', job.connector_id);
    if (probeUpdateError) {
      console.error('[agent-runtime] supports_tools update failed:', probeUpdateError.message);
    }
  }

  if (outcome.ok) {
    // 7a. Успех: единый терминал контура (INV-04) + receipt.
    // Файлы агента — ДО терминала: манифест уходит в metadata прогона (как в
    // MCP-пути opsTerminalCore), bot-notify отправит их вместе с карточкой.
    // ONIT-61/68: сначала резолвим attachment_ids (файлы, созданные runtime-
    // инструментами в этом исполнении), затем обычные attachments с дедупом.
    const generatedIds = outcome.result.attachmentIds ?? [];
    const generated =
      generatedIds.length > 0
        ? await resolveGeneratedAttachments(supabase, {
            workspaceId: job.workspace_id,
            taskId: task.id,
            executionId: leaseJob.execution_id,
            ids: generatedIds,
          })
        : { manifest: [], missing: [] };

    const files = await persistRunAttachments(supabase, {
      workspaceId: job.workspace_id,
      taskId: task.id,
      executionId: leaseJob.execution_id,
      raw: outcome.result.attachments,
      // Забор файла: хост и ключ берём из коннектора, никогда из ответа модели.
      baseUrl: job.base_url,
      apiKey,
      // Авторство вложения: без uploaded_by агент не мог удалить собственную
      // задачу (delete_task считает NULL чужим).
      uploadedBy: agentWorkerId,
      existingManifest: generated.manifest,
    });

    const manifest = [...generated.manifest, ...files.manifest];
    const rejected = [
      ...files.rejected,
      ...generated.missing.map((id) => ({
        filename: id,
        reason: 'attachment_id не найден в этом исполнении',
      })),
    ];
    const failed = files.failed;

    if (rejected.length > 0 || failed.length > 0) {
      await logEvent(supabase, job, 'agent_attachments_dropped', {
        run_id: runId,
        rejected,
        failed,
      });
    }

    // Имя файла без содержимого — не вложение, а обещание агента. Пишем в
    // response_digest как диагностику, но НЕ отдельным комментарием в задаче:
    // после починки контракта (агент наконец видит требование приложить файл)
    // этот случай должен исчезнуть, а пока он добавлял бы вторую строку в
    // ленту задачи ради того, что уже видно в agent_runs.
    const claimed = outcome.result.claimedFiles;

    // Файл просили, а он не доехал → причина уходит в комментарий задачи, а не
    // только в agent_runs: до сих пор потеря была видна лишь в метаданных
    // прогона, которые никто не читает (deliveryNote.ts).
    const deliveryNote = buildDeliveryNote({
      manifestCount: manifest.length,
      claimed,
      rejected,
      failed,
    });
    const details = withDeliveryNote(outcome.result.details, deliveryNote);
    const effectiveMetadata =
      outcome.result.outcome === 'escalate'
        ? applyCheckpointPolicyToMetadata(outcome.result.metadata, checkpointPolicy)
        : outcome.result.metadata;

    const terminalMetadata = {
      ...effectiveMetadata,
      ...(details ? { details } : {}),
      ...(outcome.result.recommendation
        ? { recommendation: outcome.result.recommendation }
        : {}),
      ...(claimed.length > 0 ? { claimed_files: claimed } : {}),
      source: 'hosted_connector',
      run_id: runId,
      model: outcome.usage.model ?? job.model,
      usage: outcome.usage,
      ...(manifest.length > 0 ? { attachments: manifest } : {}),
      ...(rejected.length > 0 ? { attachments_rejected: rejected } : {}),
      ...(failed.length > 0 ? { attachments_failed: failed } : {}),
    };
    const callTerminal = (taskVersion: number) =>
      supabase.rpc('ops_terminal', {
        p_execution_id: leaseJob.execution_id,
        p_runtime_id: runtimeId,
        p_task_id: task.id,
        p_task_version: taskVersion,
        p_outcome: outcome.result.outcome,
        p_summary: outcome.result.summary,
        p_metadata: terminalMetadata,
        p_next_owner: outcome.result.nextOwner,
      });
    const terminalErrorCode = (call: { data: unknown; error: unknown }): string | null => {
      if (call.error) return null;
      return (
        ((call.data as Record<string, unknown> | null)?.error as { code?: string } | null)
          ?.code ?? null
      );
    };

    let terminalCall = await callTerminal(task.version);
    let terminalConflictRetried = false;
    let terminalActualVersion: number | null = null;

    // 210: version_conflict → ОДИН guarded retry, только если fencing цел
    // (задача всё ещё in_progress, claim наш, assigned_to не менялся).
    // Иначе не перезаписываем чужое состояние — уходим в ops_nack ниже.
    if (!terminalCall.error && terminalErrorCode(terminalCall) === 'version_conflict') {
      const recovery = await recoverVersionConflict(supabase, {
        taskId: task.id,
        executionId: leaseJob.execution_id,
        expectedVersion: task.version,
        snapshotAssignedTo: task.assigned_to ?? null,
      });
      terminalActualVersion = recovery.actualVersion ?? null;
      if (recovery.ok && typeof recovery.version === 'number') {
        terminalCall = await callTerminal(recovery.version);
        terminalConflictRetried = true;
      }
    }

    const terminalError = terminalCall.error;
    const terminalCode = terminalErrorCode(terminalCall);

    if (terminalError || terminalCode) {
      const code = String(terminalCode ?? 'terminal_error');
      // Детерминированный отказ (есть код RPC): ops_nack('other') для
      // version_conflict закрывает execution и возвращает задачу в очередь
      // (или эскалирует по max_attempts) вместо 20-минутного простоя до reaper;
      // вложения прогона удаляются только при доказанном непринятии результата.
      const rejection = terminalCode
        ? await handleTerminalRejection(supabase, {
            workspaceId: job.workspace_id,
            taskId: task.id,
            executionId: leaseJob.execution_id,
            runtimeId,
            receipt: leaseJob.receipt,
            code: terminalCode,
            expectedVersion: task.version,
            actualVersion: terminalActualVersion,
            retried: terminalConflictRetried,
            detail: terminalError?.message ?? undefined,
          })
        : null;
      const runCancelled = rejection?.executionStatus === 'cancelled';
      const terminalDiag = {
        stage: 'terminal',
        code: runCancelled ? 'cancelled_by_human' : code,
        ...(runCancelled ? { terminal_rpc_code: code } : {}),
        expected_version: task.version,
        actual_version: terminalActualVersion,
        retried: terminalConflictRetried,
        ...(rejection
          ? {
              nacked: rejection.nacked,
              cleaned: rejection.cleaned,
              removed: rejection.removed,
              ...(rejection.storageFailed > 0 ? { storage_failed: rejection.storageFailed } : {}),
              ...(rejection.cleanupError ? { cleanup_error: rejection.cleanupError } : {}),
              execution_status: rejection.executionStatus,
              execution_terminal_outcome: rejection.executionTerminalOutcome,
            }
          : {}),
      };
      await supabase
        .from('agent_runs')
        .update({
          status: runCancelled ? 'cancelled' : 'failed',
          error_code: runCancelled ? 'cancelled_by_human' : code,
          error_text: runCancelled
            ? 'Задача остановлена человеком.'
            : terminalError?.message ?? 'ops_terminal rejected the result',
          usage: outcome.usage,
          response_digest: { terminal: terminalDiag },
          finished_at: new Date().toISOString(),
          next_poll_at: null,
        })
        .eq('id', runId);
      await logEvent(supabase, job, 'agent_run_failed', { run_id: runId, ...terminalDiag });
      return {
        outbox_id: job.outbox_id,
        status: runCancelled ? 'cancelled_by_human' : 'terminal_rejected',
        error: runCancelled ? 'cancelled_by_human' : code,
      };
    }

    // ACK — вторая фаза доставки (терминал уже зафиксирован, поэтому best-effort).
    await supabase.rpc('ops_ack', {
      p_execution_id: leaseJob.execution_id,
      p_runtime_id: runtimeId,
      p_receipt: leaseJob.receipt,
    });

    const cleanup = await cleanupUnsubmittedRuntimeAttachments(supabase, {
      workspaceId: job.workspace_id,
      taskId: task.id,
      executionId: leaseJob.execution_id,
      keepIds: generatedIds,
      keepFilenames: manifest.map((item) => item.filename),
    });
    if (cleanup.error || cleanup.storageFailed > 0) {
      console.error('[agent-runtime] cleanup intermediate attachments:', JSON.stringify(cleanup));
    }

    await supabase
      .from('agent_runs')
      .update({
        status: 'collected',
        provider_run_id: outcome.providerRunId,
        usage: outcome.usage,
        response_digest: {
          outcome: outcome.result.outcome,
          summary_length: outcome.result.summary.length,
          details_length: outcome.result.details?.length ?? 0,
          raw_length: outcome.rawLength,
          next_owner: outcome.result.nextOwner,
          // Мягкий разбор конверта не должен быть молчаливым (provider.ts).
          coerced: outcome.result.coerced,
          attachments: manifest.length,
          recommendation: outcome.result.recommendation,
          claimed_files: claimed,
          ...(terminalConflictRetried
            ? { terminal_retried: true, terminal_actual_version: terminalActualVersion }
            : {}),
          ...(outcome.result.outcome === 'escalate'
            ? { checkpoint: effectiveMetadata.checkpoint === true }
            : {}),
          ...(outcome.diagnostics ? { loop: outcome.diagnostics } : {}),
          ...(outcome.diagnostics?.meter_last ? { meter_last: outcome.diagnostics.meter_last } : {}),
          // Сырой ответ на успехе: без него кейс «агент назвал файл, которого
          // нет» невозможно отличить от «файл был, но не распарсился».
          // Раньше raw_preview писался только на провале — это и был дефект.
          // observed_keys здесь НЕ дублируем: на мягком пути он уже едет
          // в metadata (provider.ts) и оттуда — в карточку эскалации.
          raw_preview: outcome.rawPreview,
        },
        finished_at: new Date().toISOString(),
        next_poll_at: null,
      })
      .eq('id', runId);

    await logEvent(supabase, job, 'agent_run_collected', {
      run_id: runId,
      outcome: outcome.result.outcome,
    });

    return { outbox_id: job.outbox_id, status: 'collected', outcome: outcome.result.outcome };
  }

  // ONIT-86: остановка человеком — не business-фейл и не повод для ops_nack
  // (execution уже closed cancelled). Артефакты прогона сохраняем, прогон
  // закрываем статусом cancelled (не failed — не попадает в очередь «Не справился»).
  if (outcome.code === 'cancelled_by_human') {
    await supabase
      .from('agent_runs')
      .update({
        status: 'cancelled',
        error_code: 'cancelled_by_human',
        error_text: outcome.message.slice(0, 500),
        usage: outcome.usage ?? null,
        response_digest: {
          error_code: 'cancelled_by_human',
          ...(outcome.diagnostics ? { loop: outcome.diagnostics } : {}),
          ...(outcome.diagnostics?.meter_last ? { meter_last: outcome.diagnostics.meter_last } : {}),
        },
        finished_at: new Date().toISOString(),
        next_poll_at: null,
      })
      .eq('id', runId);

    await logEvent(supabase, job, 'agent_run_failed', {
      run_id: runId,
      code: 'cancelled_by_human',
      nack: null,
    });

    return { outbox_id: job.outbox_id, status: 'cancelled_by_human' };
  }

  // 7b. Провал. unauthorized — ошибка конфигурации (жжёт попытки впустую) →
  // unsupported_task (эскалация человеку). Остальное — transient_error (requeue).
  const nackReason = outcome.code === 'unauthorized' ? 'unsupported_task' : 'transient_error';
  // Корень провала (класс + превью ответа) — в nack_detail: он доезжает до
  // task.metadata и карточки эскалации, иначе после 3 попыток остаётся
  // безликое «max_attempts».
  const nackDetail = failureDetail(outcome);

  await supabase.rpc('ops_nack', {
    p_execution_id: leaseJob.execution_id,
    p_runtime_id: runtimeId,
    p_receipt: leaseJob.receipt,
    p_reason: nackReason,
    p_detail: nackDetail,
  });

  await supabase
    .from('agent_runs')
    .update({
      status: 'failed',
      error_code: outcome.code,
      error_text: outcome.message.slice(0, 500),
      usage: outcome.usage ?? null,
      // Что именно ответил агент: response_digest вместо null — иначе диагноз
      // провала упирается в «Агент вернул не JSON-контракт» без деталей.
      response_digest: {
        error_code: outcome.code,
        status: outcome.status ?? null,
        raw_preview: outcome.rawPreview ?? null,
        observed_keys: outcome.observedKeys ?? null,
        ...(outcome.diagnostics ? { loop: outcome.diagnostics } : {}),
        ...(outcome.diagnostics?.meter_last ? { meter_last: outcome.diagnostics.meter_last } : {}),
      },
      finished_at: new Date().toISOString(),
      next_poll_at: null,
    })
    .eq('id', runId);

  await logEvent(supabase, job, 'agent_run_failed', {
    run_id: runId,
    code: outcome.code,
    nack: nackReason,
    detail: nackDetail,
  });

  return { outbox_id: job.outbox_id, status: 'failed', error: outcome.code };
}

// ============================================================================
// Осиротевший прогон: вызов функции умер между lease и terminal
// ============================================================================

async function handleDueRun(
  supabase: SupabaseClient,
  run: DueRun,
): Promise<Record<string, unknown>> {
  const now = new Date().toISOString();

  // Execution мог закрыться сам (человек подвинул задачу / репер / успешный
  // terminal перед падением) — вмешиваться нельзя, только закрыть журнал.
  const { data: execRaw } = await supabase
    .from('task_executions')
    .select('status, terminal_outcome')
    .eq('id', run.execution_id)
    .maybeSingle();

  const exec = execRaw as Record<string, unknown> | null;

  if (exec && exec.status !== 'open') {
    const wasCancelled = exec.status === 'cancelled';
    // 210: execution закрыт без terminal_outcome (reaper/human override/nack) —
    // результат не принят, вложения прогона осиротели. Если terminal_outcome
    // заполнен, файлы могли быть приняты терминалом — не трогаем.
    // ONIT-86: при отмене человеком частичные артефакты сохраняем.
    if (exec.terminal_outcome == null && !wasCancelled) {
      const cleanup = await cleanupOrphanedRunAttachments(supabase, {
        workspaceId: run.workspace_id,
        taskId: run.task_id,
        executionId: run.execution_id,
      });
      if (cleanup.error || cleanup.storageFailed > 0) {
        console.error('[agent-runtime] orphan cleanup failed:', JSON.stringify(cleanup));
      }
    }
    await supabase
      .from('agent_runs')
      .update({
        status: wasCancelled ? 'cancelled' : 'collected',
        error_code: wasCancelled ? 'cancelled_by_human' : 'run_orphaned_execution_closed',
        error_text: wasCancelled
          ? 'Задача остановлена человеком.'
          : `execution ${String(exec.status)}; результат не собран`,
        finished_at: now,
        next_poll_at: null,
      })
      .eq('id', run.run_id);

    return {
      run_id: run.run_id,
      status: wasCancelled ? 'cancelled_by_human' : 'orphan_execution_closed',
    };
  }

  // Нужен настоящий receipt из dispatch_receipts — синтетический RPC не примет.
  const { data: receiptRaw } = await supabase
    .from('dispatch_receipts')
    .select('receipt')
    .eq('execution_id', run.execution_id)
    .maybeSingle();

  const receipt = (receiptRaw as Record<string, unknown> | null)?.receipt;

  let orphanCleaned = false;
  let orphanCleanupError: string | null = null;
  if (typeof receipt === 'string') {
    // nack вернёт задачу в outbox (или эскалирует на max_attempts) — fail-loud.
    const { data: nackData, error: nackError } = await supabase.rpc('ops_nack', {
      p_execution_id: run.execution_id,
      p_runtime_id: run.runtime_id,
      p_receipt: receipt,
      p_reason: 'transient_error',
      p_detail: 'agent runtime invocation ended before terminal',
    });
    const nackCode =
      ((nackData as { error?: { code?: string } } | null)?.error?.code) ?? null;
    if (!nackError && !nackCode) {
      // 210: nack принят — execution точно не принял результат, убираем
      // runtime-вложения этого прогона, чтобы не копить сирот.
      const cleanup = await cleanupOrphanedRunAttachments(supabase, {
        workspaceId: run.workspace_id,
        taskId: run.task_id,
        executionId: run.execution_id,
      });
      orphanCleaned = cleanup.cleaned;
      if (cleanup.error) orphanCleanupError = cleanup.error;
      if (cleanup.error || cleanup.storageFailed > 0) {
        console.error('[agent-runtime] orphan cleanup failed:', JSON.stringify(cleanup));
      }
    } else {
      orphanCleanupError = nackError?.message ?? nackCode ?? 'nack_failed';
      if (orphanCleanupError) orphanCleanupError = String(orphanCleanupError).slice(0, 200);
    }
  }

  await supabase
    .from('agent_runs')
    .update({
      status: 'failed',
      error_code: 'run_orphaned',
      error_text: 'Вызов рантайма завершился без результата — задача возвращена в очередь.',
      finished_at: now,
      next_poll_at: null,
    })
    .eq('id', run.run_id);

  await logEvent(
    supabase,
    { workspace_id: run.workspace_id, task_id: run.task_id, agent_name: run.agent_name },
    'agent_run_failed',
    {
      run_id: run.run_id,
      code: 'run_orphaned',
      cleaned: orphanCleaned,
      ...(orphanCleanupError ? { cleanup_error: orphanCleanupError } : {}),
    },
  );

  return { run_id: run.run_id, status: 'orphan_nacked' };
}

