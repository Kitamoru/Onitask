'use server';

/**
 * POST /api/sprints/[id]/complete — US-06: завершение спринта по визарду.
 *
 * Тело: { resolutions: [{ task_id, action: 'next_sprint'|'backlog'|'delete',
 *         target_sprint_id? }], next_sprint?: { name, start_date, end_date, goal? } }
 *
 * Права: только owner/admin воркспейса спринта (AC-06-3). Не-member или
 * member получает 403; чужой/несуществующий спринт — 404.
 * Вся работа с БД — в одной транзакции RPC complete_sprint (миграция 189).
 */

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '../../../../../../lib/supabase';
import {
  authenticateRequest,
  extractInitData,
  isWorkspaceMember,
  getActiveWorkerInWorkspace,
} from '../../../../../../lib/api-auth';
import {
  canManageSprints,
  parseCompleteSprintBody,
} from '../../../../../../lib/sprintComplete';

function sprintNotFound() {
  return NextResponse.json({ error: 'Спринт не найден' }, { status: 404 });
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    // initData — из клона ДО чтения тела (паттерн sprints/[id]).
    const initData = await extractInitData(request);
    const auth = await authenticateRequest(initData);
    if (!auth.authenticated) {
      return NextResponse.json(
        { error: auth.error || 'Не авторизован' },
        { status: auth.status || 401 },
      );
    }

    const { id: sprintId } = await params;
    const body = await request.json().catch(() => null);
    const parsed = parseCompleteSprintBody(body);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }

    const supabase = createServerClient();

    const { data: sprint, error: fetchError } = await supabase
      .from('sprints')
      .select('id, status, workspace_id')
      .eq('id', sprintId)
      .maybeSingle();

    if (fetchError) {
      return NextResponse.json({ error: fetchError.message }, { status: 500 });
    }
    if (!sprint) return sprintNotFound();

    if (!(await isWorkspaceMember(auth.profileId!, sprint.workspace_id))) {
      return sprintNotFound();
    }

    const actor = await getActiveWorkerInWorkspace(auth.profileId!, sprint.workspace_id);
    if (!actor || !canManageSprints(actor.role)) {
      return NextResponse.json(
        { error: 'Завершать спринт может только владелец или администратор' },
        { status: 403 },
      );
    }

    if (sprint.status !== 'planning' && sprint.status !== 'active') {
      return NextResponse.json(
        { error: 'Спринт уже завершён' },
        { status: 409 },
      );
    }

    const anySupabase = supabase as any;
    const { data: result, error: rpcError } = await anySupabase.rpc('complete_sprint', {
      p_sprint_id: sprintId,
      p_resolutions: parsed.resolutions,
      p_new_sprint: parsed.nextSprint,
    });

    if (rpcError) {
      const message = String(rpcError.message ?? '');
      if (message.includes('sprint_not_found')) return sprintNotFound();
      if (message.includes('invalid_status')) {
        return NextResponse.json({ error: 'Спринт уже завершён' }, { status: 409 });
      }
      if (message.includes('resolutions_mismatch')) {
        return NextResponse.json(
          { error: 'Список задач спринта изменился — обновите доску и повторите' },
          { status: 400 },
        );
      }
      if (message.includes('target_sprint_invalid')) {
        return NextResponse.json(
          { error: 'Некорректный следующий спринт' },
          { status: 400 },
        );
      }
      if (message.includes('invalid_new_sprint')) {
        return NextResponse.json(
          { error: 'Некорректные данные следующего спринта' },
          { status: 400 },
        );
      }
      if (message.includes('invalid_resolutions')) {
        return NextResponse.json(
          { error: 'Некорректные решения по задачам' },
          { status: 400 },
        );
      }
      console.error('[POST /api/sprints/:id/complete] rpc error', rpcError);
      return NextResponse.json(
        { error: 'Не удалось завершить спринт' },
        { status: 500 },
      );
    }

    return NextResponse.json({ success: true, result: result ?? null });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 },
    );
  }
}
