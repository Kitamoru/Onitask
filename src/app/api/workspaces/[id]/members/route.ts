'use server';

/**
 * POST /api/workspaces/[id]/members — Add or reactivate workers in a workspace.
 *
 * Upserts workers by source_ids:
 *   - If a worker row already exists (UNIQUE workspace_id + source_id), sets is_active = true.
 *   - If no row exists, creates a new worker with role = 'member'.
 *
 * Only owner/admin of the workspace can perform this action.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, extractInitData, getActiveWorkerInWorkspace } from '../../../../../../lib/api-auth';
import { createServerClient } from '../../../../../../lib/supabase';

/**
 * GET /api/workspaces/[id]/members — активные люди доски.
 *
 * Нужен там, где выбирают исполнителя-человека вне карточки задачи
 * (ONIT-84: «Передать человеку» в очереди эскалаций). Достаточно членства.
 */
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

    const { id: workspaceId } = await params;
    const actorWorker = await getActiveWorkerInWorkspace(auth.profileId!, workspaceId);
    if (!actorWorker) {
      return NextResponse.json({ error: 'Доступ запрещён' }, { status: 403 });
    }

    const supabase = createServerClient();
    const { data, error } = await supabase
      .from('workers')
      .select('id, display_name, role_title')
      .eq('workspace_id', workspaceId)
      .eq('type', 'human')
      .eq('is_active', true)
      .order('display_name', { ascending: true });
    if (error) {
      console.error('members: list error', error);
      return NextResponse.json({ error: 'Не удалось загрузить участников' }, { status: 500 });
    }

    return NextResponse.json({ workers: data ?? [] });
  } catch (err) {
    console.error('members: unexpected error', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 },
    );
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    // 1. Auth
    const auth = await authenticateRequest(await extractInitData(request));
    if (!auth.authenticated) {
      return NextResponse.json(
        { error: auth.error || 'Не авторизован' },
        { status: auth.status || 401 },
      );
    }

    const { id: workspaceId } = await params;
    const body = await request.json();
    const rawSourceIds = body.source_ids as unknown;
    if (!Array.isArray(rawSourceIds) || rawSourceIds.length === 0) {
      return NextResponse.json(
        { error: 'Необходим массив source_ids' },
        { status: 400 },
      );
    }
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (
      rawSourceIds.length > 100 ||
      rawSourceIds.some((id) => typeof id !== 'string' || !uuidPattern.test(id))
    ) {
      return NextResponse.json(
        { error: 'source_ids должен содержать до 100 корректных UUID' },
        { status: 400 },
      );
    }
    const sourceIds = Array.from(new Set(rawSourceIds as string[]));

    const supabase = createServerClient();
    const profileId = auth.profileId!;

    // 2. Verify actor is owner/admin of this workspace
    const actorWorker = await getActiveWorkerInWorkspace(profileId, workspaceId);
    if (!actorWorker) {
      return NextResponse.json({ error: 'Доступ запрещён' }, { status: 403 });
    }

    if (actorWorker.role !== 'owner' && actorWorker.role !== 'admin') {
      return NextResponse.json(
        { error: 'Только владелец или администратор может добавлять коллег' },
        { status: 403 },
      );
    }

    // 3. Читаем существующих воркеров одним запросом: нужен для защиты owner
    // и сохранения роли (раньше upsert молча сбрасывал role в 'member').
    const { data: existingWorkers, error: existingError } = await supabase
      .from('workers')
      .select('id, source_id, role, is_active, display_name')
      .eq('workspace_id', workspaceId)
      .in('source_id', sourceIds);
    if (existingError) {
      console.error('members: existing workers query error', existingError);
      return NextResponse.json(
        { error: 'Не удалось проверить участников' },
        { status: 500 },
      );
    }
    const existing = (existingWorkers ?? []) as Array<{
      id: string;
      source_id: string | null;
      role: string | null;
      is_active: boolean | null;
      display_name: string | null;
    }>;

    // Владельца нельзя понизить/перезаписать этой ручкой — отклоняем весь
    // запрос до любых записей (без частичных изменений).
    if (existing.some((w) => w.role === 'owner')) {
      return NextResponse.json(
        { error: 'Нельзя изменить владельца доски', code: 'owner_protected' },
        { status: 403 },
      );
    }

    const existingBySource = new Map(
      existing.filter((w) => w.source_id).map((w) => [String(w.source_id), w]),
    );

    let displayNameBySource = new Map<string, string>();
    if (sourceIds.length > 0) {
      const { data: profiles, error: profilesError } = await supabase
        .from('profiles')
        .select('id, display_name')
        .in('id', sourceIds);
      if (profilesError) {
        console.error('members: profiles query error', profilesError);
        return NextResponse.json(
          { error: 'Не удалось загрузить профили' },
          { status: 500 },
        );
      }
      displayNameBySource = new Map(
        ((profiles ?? []) as Array<{ id: string; display_name: string | null }>).map((p) => [
          p.id,
          p.display_name || '',
        ]),
      );
    }

    let addedCount = 0;

    // 4. Существующие не-owner: роль и type сохраняются; правим только
    // is_active/display_name и только если реально есть что менять.
    for (const sourceId of sourceIds) {
      const existingWorker = existingBySource.get(sourceId);
      if (!existingWorker) continue;
      const nextDisplayName = displayNameBySource.get(sourceId) ?? '';
      const patch: { is_active?: boolean; display_name?: string } = {};
      if (existingWorker.is_active !== true) patch.is_active = true;
      if (nextDisplayName && nextDisplayName !== (existingWorker.display_name ?? '')) {
        patch.display_name = nextDisplayName;
      }
      if (Object.keys(patch).length > 0) {
        const { error: updateError } = await supabase
          .from('workers')
          .update(patch)
          .eq('id', existingWorker.id)
          .eq('workspace_id', workspaceId);
        if (updateError) {
          console.error('members: update error', updateError);
          return NextResponse.json(
            { error: 'Не удалось обновить участника' },
            { status: 500 },
          );
        }
      }
      addedCount++;
    }

    // 5. Новые участники — одним batch-insert с ролью member.
    const newRows = sourceIds
      .filter((id) => !existingBySource.has(id))
      .map((id) => ({
        workspace_id: workspaceId,
        source_id: id,
        type: 'human',
        role: 'member',
        display_name: displayNameBySource.get(id) ?? '',
        is_active: true,
      }));
    if (newRows.length > 0) {
      const { error: insertError } = await supabase.from('workers').insert(newRows);
      if (insertError) {
        console.error('members: insert error', insertError);
        return NextResponse.json(
          { error: 'Не удалось добавить участников' },
          { status: 500 },
        );
      }
      addedCount += newRows.length;
    }

    return NextResponse.json({ success: true, added: addedCount });
  } catch (err) {
    console.error('members: unexpected error', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 },
    );
  }
}