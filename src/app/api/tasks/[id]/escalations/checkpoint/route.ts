'use server';

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../../../lib/supabase';
import {
  authenticateRequest,
  extractInitData,
  isWorkspaceMember,
} from '../../../../../../../lib/api-auth';
import { applyCheckpointDecision } from '@/lib/server/escalationActions';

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
    const comment = typeof body.comment === 'string' ? body.comment : null;

    const supabase = createServerClient() as any;
    const res = await applyCheckpointDecision({
      supabase,
      profileId: auth.profileId!,
      taskId,
      action,
      comment,
    });
    if (!res.ok) {
      return NextResponse.json({ error: res.message }, { status: res.status });
    }
    return NextResponse.json(res.data);
  } catch (err) {
    console.error('escalations/checkpoint POST: unexpected error', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Не удалось выполнить действие контрольной точки' },
      { status: 500 },
    );
  }
}
