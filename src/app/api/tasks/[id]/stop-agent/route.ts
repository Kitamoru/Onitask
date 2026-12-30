'use server';

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../../lib/supabase';
import {
  authenticateRequest,
  extractInitData,
  getActiveWorkerInWorkspace,
  isWorkspaceMember,
} from '../../../../../../lib/api-auth';
import { enrichTaskRow } from '../../../../../../lib/taskEnrichment';
import type { Database } from '../../../../../../types/supabase';

type TasksRow = Database['public']['Tables']['tasks']['Row'];

const ERROR_STATUS: Record<string, number> = {
  invalid_request: 400,
  forbidden: 403,
  task_not_found: 404,
  execution_not_found: 404,
  claim_closed: 409,
  stale_claim: 409,
  task_already_claimed: 409,
};

const ERROR_MESSAGES: Record<string, string> = {
  invalid_request: 'Проверьте параметры остановки',
  forbidden: 'Недостаточно прав: остановить может автор задачи, исполнитель или администратор',
  task_not_found: 'Задача не найдена',
  execution_not_found: 'Выполнение уже не найдено',
  claim_closed: 'Задача уже не выполняется агентом',
  stale_claim: 'Задача уже не выполняется агентом',
  task_already_claimed: 'Задача уже выполняется другим запуском',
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
    const supabase = createServerClient();

    const { data: task, error: taskError } = await supabase
      .from('tasks')
      .select('id, workspace_id, column, active_claim_id')
      .eq('id', taskId)
      .maybeSingle();

    if (taskError) return NextResponse.json({ error: taskError.message }, { status: 500 });
    if (!task || !(await isWorkspaceMember(auth.profileId!, task.workspace_id))) {
      return NextResponse.json({ error: 'Задача не найдена' }, { status: 404 });
    }

    const actor = await getActiveWorkerInWorkspace(auth.profileId!, task.workspace_id);
    if (!actor) {
      return NextResponse.json({ error: 'Нет доступа к рабочей области' }, { status: 403 });
    }

    let executionId =
      typeof task.active_claim_id === 'string' && task.active_claim_id
        ? task.active_claim_id
        : null;

    if (!executionId) {
      const { data: latestExec } = await supabase
        .from('task_executions')
        .select('id, status')
        .eq('task_id', taskId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (latestExec?.status === 'open') {
        executionId = latestExec.id as string;
      } else if (latestExec?.status === 'cancelled') {
        // Идемпотентный повтор (двойной тап): задача уже остановлена.
        const { data: freshTask } = await supabase
          .from('tasks')
          .select('*')
          .eq('id', taskId)
          .maybeSingle();
        return NextResponse.json({
          success: true,
          already_cancelled: true,
          task: freshTask ? await enrichTaskRow(freshTask as TasksRow) : null,
        });
      } else {
        return NextResponse.json(
          { error: 'Задача сейчас не выполняется агентом' },
          { status: 409 },
        );
      }
    }

    const { data, error } = await (supabase as any).rpc('ops_cancel', {
      p_execution_id: executionId,
      p_actor_worker_id: actor.id,
      p_reason: null,
    });

    const result = (data ?? null) as Record<string, unknown> | null;
    const code =
      result?.error && typeof result.error === 'object'
        ? (result.error as { code?: string }).code
        : undefined;

    if (error || code) {
      const message = code
        ? ERROR_MESSAGES[code] ?? 'Не удалось остановить выполнение'
        : 'Не удалось остановить выполнение';
      return NextResponse.json(
        { error: message },
        { status: code ? ERROR_STATUS[code] ?? 409 : 500 },
      );
    }
    if (!result?.success) {
      return NextResponse.json({ error: 'Не удалось остановить выполнение' }, { status: 500 });
    }

    const { data: freshTask, error: freshError } = await supabase
      .from('tasks')
      .select('*')
      .eq('id', taskId)
      .maybeSingle();
    if (freshError) {
      return NextResponse.json({ error: freshError.message }, { status: 500 });
    }
    const responseTask = freshTask ? await enrichTaskRow(freshTask as TasksRow) : null;

    try {
      await supabase.channel('flowboard-metrics').send({
        type: 'broadcast',
        event: 'task_changed',
        payload: { workspace_id: task.workspace_id, task_id: taskId, stopped: true },
      });
    } catch {
      // Broadcast is best-effort
    }

    return NextResponse.json({
      success: true,
      already_cancelled: result.already_cancelled === true,
      task: responseTask,
    });
  } catch (err) {
    console.error('tasks/stop-agent POST: unexpected error', err);
    return NextResponse.json(
      { error: 'Не удалось остановить выполнение' },
      { status: 500 },
    );
  }
}
