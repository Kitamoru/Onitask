'use server';

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../../../lib/supabase';
import {
  authenticateRequest,
  extractInitData,
  getActiveWorkerInWorkspace,
  isWorkspaceMember,
} from '../../../../../../../lib/api-auth';

const ERROR_STATUS: Record<string, number> = {
  invalid_request: 400,
  forbidden: 403,
  task_not_found: 404,
  task_done: 409,
  task_blocked: 409,
  task_already_claimed: 409,
  agent_not_assigned: 409,
};

const ERROR_MESSAGES: Record<string, string> = {
  invalid_request: 'Не удалось запустить задачу повторно',
  forbidden: 'Нет доступа к рабочей области',
  task_not_found: 'Задача не найдена',
  task_done: 'Завершённую задачу нельзя запустить повторно',
  task_blocked: 'Сначала снимите блокировку задачи',
  task_already_claimed: 'Задача уже выполняется',
  agent_not_assigned: 'Задача не назначена активному AI-агенту',
};

/** Ответ агенту — тот же лимит, что CHECK task_comments_body_check. */
const MAX_ANSWER_LENGTH = 2000;

/** Тело необязательно: «Попробовать снова» зовёт роут без него. */
async function readAnswer(request: NextRequest): Promise<string | null> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return null;
  }
  const raw = (body as { answer?: unknown } | null)?.answer;
  if (typeof raw !== 'string') return null;
  const answer = raw.trim();
  return answer.length > 0 ? answer : null;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await authenticateRequest(await extractInitData(request));
    if (!auth.authenticated) {
      return NextResponse.json(
        { error: auth.error || 'Не авторизован' },
        { status: auth.status || 401 },
      );
    }

    const { id: taskId } = await params;
    const answer = await readAnswer(request);
    if (answer && answer.length > MAX_ANSWER_LENGTH) {
      return NextResponse.json(
        { error: 'Ответ не должен превышать 2000 символов' },
        { status: 400 },
      );
    }
    const supabase = createServerClient();
    const { data: task, error: taskError } = await supabase
      .from('tasks')
      .select('workspace_id')
      .eq('id', taskId)
      .maybeSingle();
    if (taskError) {
      return NextResponse.json({ error: taskError.message }, { status: 500 });
    }
    if (!task || !(await isWorkspaceMember(auth.profileId!, task.workspace_id))) {
      return NextResponse.json({ error: 'Задача не найдена' }, { status: 404 });
    }

    const actor = await getActiveWorkerInWorkspace(auth.profileId!, task.workspace_id);
    if (!actor) {
      return NextResponse.json({ error: 'Нет доступа к рабочей области' }, { status: 403 });
    }

    const { data, error } = await (supabase as any).rpc('operator_retry_escalation', {
      p_workspace_id: task.workspace_id,
      p_task_id: taskId,
      p_actor_worker_id: actor.id,
      p_answer: answer,
    });
    const result = data as Record<string, unknown> | null;
    const code = result?.error && typeof result.error === 'object'
      ? (result.error as { code?: string }).code
      : undefined;
    if (error || code) {
      const message = code
        ? ERROR_MESSAGES[code] ?? 'Не удалось запустить задачу повторно'
        : 'Не удалось запустить задачу повторно';
      return NextResponse.json(
        { error: message },
        { status: code ? ERROR_STATUS[code] ?? 409 : 500 },
      );
    }
    if (!result?.success) {
      return NextResponse.json({ error: 'Не удалось запустить задачу повторно' }, { status: 500 });
    }

    // Успешный повтор снимает escalation-карточку, но старые failed-прогоны
    // этой задачи не должны всплывать в «Требует внимания» снова.
    try {
      const nowIso = new Date().toISOString();
      const { data: failedRunRows } = await supabase
        .from('agent_runs')
        .select('id')
        .eq('workspace_id', task.workspace_id)
        .eq('task_id', taskId)
        .eq('status', 'failed');
      const failedRunIds = ((failedRunRows ?? []) as Array<{ id: string }>).map((run) => run.id);
      if (failedRunIds.length > 0) {
        const { error: stateError } = await (supabase as any).from('attention_item_state').upsert(
          failedRunIds.map((runId) => ({
            workspace_id: task.workspace_id,
            item_kind: 'failed',
            item_ref: runId,
            processed_at: nowIso,
            processed_by: actor.id,
            updated_at: nowIso,
          })),
          { onConflict: 'workspace_id,item_kind,item_ref' },
        );
        if (stateError) console.error('escalations/retry: failed attention state upsert error', stateError);
      }
    } catch (cleanupError) {
      console.error('escalations/retry: failed attention state cleanup error', cleanupError);
    }

    try {
      await supabase.channel('flowboard-metrics').httpSend('task_changed', {
        workspace_id: task.workspace_id,
        task_id: taskId,
        escalation_retried: true,
      });
    } catch { /* best effort */ }

    return NextResponse.json(result);
  } catch (err) {
    console.error('escalations/retry: unexpected error', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Не удалось запустить задачу повторно' },
      { status: 500 },
    );
  }
}
