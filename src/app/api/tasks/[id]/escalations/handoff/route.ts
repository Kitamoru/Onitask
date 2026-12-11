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
  target_not_found: 404,
  task_done: 409,
  task_already_claimed: 409,
};

const ERROR_MESSAGES: Record<string, string> = {
  invalid_request: 'Не удалось передать задачу',
  forbidden: 'Нет доступа к рабочей области',
  task_not_found: 'Задача не найдена',
  target_not_found: 'Участник не найден',
  task_done: 'Завершённую задачу нельзя передать',
  task_already_claimed: 'Сначала остановите выполнение задачи',
};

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
    const body = await request.json().catch(() => null);
    const targetWorkerId = (body as { target_worker_id?: unknown } | null)?.target_worker_id;
    if (typeof targetWorkerId !== 'string' || targetWorkerId.length === 0) {
      return NextResponse.json({ error: 'Не выбран исполнитель' }, { status: 400 });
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

    const { data, error } = await (supabase as any).rpc('operator_handoff_to_human', {
      p_workspace_id: task.workspace_id,
      p_task_id: taskId,
      p_actor_worker_id: actor.id,
      p_target_worker_id: targetWorkerId,
    });
    const result = data as Record<string, unknown> | null;
    const code = result?.error && typeof result.error === 'object'
      ? (result.error as { code?: string }).code
      : undefined;
    if (error || code) {
      const message = code
        ? ERROR_MESSAGES[code] ?? 'Не удалось передать задачу'
        : 'Не удалось передать задачу';
      return NextResponse.json(
        { error: message },
        { status: code ? ERROR_STATUS[code] ?? 409 : 500 },
      );
    }
    if (!result?.success) {
      return NextResponse.json({ error: 'Не удалось передать задачу' }, { status: 500 });
    }

    try {
      await supabase.channel('flowboard-metrics').httpSend('task_changed', {
        workspace_id: task.workspace_id,
        task_id: taskId,
        escalation_handed_off: true,
      });
    } catch { /* best effort */ }

    return NextResponse.json(result);
  } catch (err) {
    console.error('escalations/handoff: unexpected error', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Не удалось передать задачу' },
      { status: 500 },
    );
  }
}
