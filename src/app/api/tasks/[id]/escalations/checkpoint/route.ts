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
  task_already_claimed: 409,
  agent_not_assigned: 409,
  checkpoint_not_found: 409,
};

const ERROR_MESSAGES: Record<string, string> = {
  invalid_request: 'Проверьте параметры действия',
  forbidden: 'Нет доступа к рабочей области',
  task_not_found: 'Задача не найдена',
  task_done: 'Завершённую задачу нельзя изменить',
  task_already_claimed: 'Задача уже выполняется',
  agent_not_assigned: 'Задача не назначена активному AI-агенту',
  checkpoint_not_found: 'Контрольная точка не найдена или уже закрыта',
};

const ACTIONS = new Set(['continue', 'accept', 'return', 'stop']);
const MAX_COMMENT_LENGTH = 2000;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export async function GET(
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
    const supabase = createServerClient();
    const { data: task, error } = await supabase
      .from('tasks')
      .select('workspace_id, metadata')
      .eq('id', taskId)
      .maybeSingle();
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    if (!task || !(await isWorkspaceMember(auth.profileId!, task.workspace_id))) {
      return NextResponse.json({ error: 'Задача не найдена' }, { status: 404 });
    }
    const meta = asRecord(task.metadata) ?? {};
    const checkpoint = asRecord(meta.checkpoint);
    if (!checkpoint) {
      return NextResponse.json({ error: 'Контрольная точка не найдена' }, { status: 404 });
    }
    const attachments = Array.isArray(checkpoint.attachments)
      ? checkpoint.attachments
          .map((item) => asRecord(item))
          .filter((item): item is Record<string, unknown> => Boolean(item))
          .map((item) => ({
            filename: String(item.filename ?? ''),
            mime_type: typeof item.mime_type === 'string' ? item.mime_type : null,
            size_bytes: typeof item.size_bytes === 'number' ? item.size_bytes : null,
          }))
          .filter((item) => item.filename)
      : [];
    return NextResponse.json({
      success: true,
      task_id: taskId,
      checkpoint: {
        summary: typeof checkpoint.summary === 'string' ? checkpoint.summary : '',
        report: typeof checkpoint.report === 'string' ? checkpoint.report : null,
        remaining_steps: Array.isArray(checkpoint.remaining_steps)
          ? checkpoint.remaining_steps.filter((s): s is string => typeof s === 'string')
          : [],
        next_action: typeof checkpoint.next_action === 'string' ? checkpoint.next_action : null,
        attachments,
        created_at: typeof checkpoint.created_at === 'string' ? checkpoint.created_at : null,
      },
    });
  } catch (err) {
    console.error('escalations/checkpoint GET: unexpected error', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Не удалось загрузить контрольную точку' },
      { status: 500 },
    );
  }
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
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const action = typeof body.action === 'string' ? body.action.trim() : '';
    if (!ACTIONS.has(action)) {
      return NextResponse.json({ error: 'Неизвестное действие контрольной точки' }, { status: 400 });
    }
    const commentRaw = typeof body.comment === 'string' ? body.comment.trim() : '';
    if (commentRaw.length > MAX_COMMENT_LENGTH) {
      return NextResponse.json({ error: 'Комментарий не должен превышать 2000 символов' }, { status: 400 });
    }
    if (action === 'return' && commentRaw.length === 0) {
      return NextResponse.json({ error: 'Для возврата нужен комментарий' }, { status: 400 });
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

    const { data, error } = await (supabase as any).rpc('operator_checkpoint_decision', {
      p_workspace_id: task.workspace_id,
      p_task_id: taskId,
      p_actor_worker_id: actor.id,
      p_action: action,
      p_comment: commentRaw || null,
    });
    const result = data as Record<string, unknown> | null;
    const code =
      result?.error && typeof result.error === 'object'
        ? (result.error as { code?: string }).code
        : undefined;
    if (error || code) {
      const message = code
        ? ERROR_MESSAGES[code] ?? 'Не удалось выполнить действие контрольной точки'
        : 'Не удалось выполнить действие контрольной точки';
      return NextResponse.json(
        { error: message },
        { status: code ? ERROR_STATUS[code] ?? 409 : 500 },
      );
    }
    if (!result?.success) {
      return NextResponse.json({ error: 'Не удалось выполнить действие контрольной точки' }, { status: 500 });
    }

    // Успешное решение контрольной точки снимает escalation-карточку; старые
    // failed-прогоны этой задачи не должны всплывать в «Требует внимания» снова
    // (та же логика, что в escalations/retry).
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
        if (stateError) console.error('escalations/checkpoint: failed attention state upsert error', stateError);
      }
    } catch (cleanupError) {
      console.error('escalations/checkpoint: failed attention state cleanup error', cleanupError);
    }

    try {
      await supabase.channel('flowboard-metrics').httpSend('task_changed', {
        workspace_id: task.workspace_id,
        task_id: taskId,
        checkpoint_action: action,
      });
    } catch { /* best effort */ }

    return NextResponse.json(result);
  } catch (err) {
    console.error('escalations/checkpoint POST: unexpected error', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Не удалось выполнить действие контрольной точки' },
      { status: 500 },
    );
  }
}
