'use server';

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../../../lib/supabase';
import { authenticateRequest, extractInitData } from '../../../../../../../lib/api-auth';
import { answerEscalation } from '@/lib/server/escalationAnswer';
import { retryFailedTask } from '@/lib/server/attentionActionHandlers';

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

    const supabase = createServerClient() as any;
    const { data: task, error: taskError } = await supabase
      .from('tasks')
      .select('id, workspace_id, needs_human, column')
      .eq('id', taskId)
      .maybeSingle();
    if (taskError) {
      return NextResponse.json({ error: taskError.message }, { status: 500 });
    }
    if (!task) {
      return NextResponse.json({ error: 'Задача не найдена' }, { status: 404 });
    }

    // needs_human=false: operator_retry_escalation — no-op (already_resolved).
    // Если это failed-пункт без эскалации — настоящий повтор через отдельную RPC.
    if (task.needs_human === false) {
      const { data: failedRun, error: failedRunError } = await supabase
        .from('agent_runs')
        .select('id')
        .eq('workspace_id', task.workspace_id)
        .eq('task_id', taskId)
        .eq('status', 'failed')
        .limit(1)
        .maybeSingle();
      if (failedRunError) {
        return NextResponse.json({ error: failedRunError.message }, { status: 500 });
      }
      if (failedRun) {
        const res = await retryFailedTask({
          supabase,
          profileId: auth.profileId!,
          workspaceId: task.workspace_id,
          taskId,
        });
        if (!res.ok) {
          return NextResponse.json({ error: res.message }, { status: res.status });
        }
        return NextResponse.json(res.data);
      }
    }

    const res = await answerEscalation({
      supabase,
      profileId: auth.profileId!,
      workspaceId: task.workspace_id,
      taskId,
      answer,
    });
    if (!res.ok) {
      return NextResponse.json({ error: res.message }, { status: res.status });
    }
    return NextResponse.json(res.data);
  } catch (err) {
    console.error('escalations/retry: unexpected error', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Не удалось запустить задачу повторно' },
      { status: 500 },
    );
  }
}
