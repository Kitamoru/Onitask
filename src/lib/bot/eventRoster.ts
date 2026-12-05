// src/lib/bot/eventRoster.ts — список людей и описания досок для парсера события.
//
// Круг участников — объединение ВСЕХ досок пользователя, а не одной текущей
// (решение владельца: «по людям, которые есть в твоих досках»). Причина:
// /event не привязан к доске, а описание с «кто есть кто» есть далеко не в
// каждой доске — в проде оно заполнено в трёх из пяти.
//
// Именно поэтому здесь не переиспользуется /api/workspaces/colleagues: тот
// отдаёт только доски, где пользователь владелец, и только через initData.

import { createClient } from '@supabase/supabase-js';
import type { EventRoster, RosterContext, RosterPerson } from './eventParticipants';

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
);

/** Описание доски в промпте — не длиннее этого. */
const MAX_CONTEXT_CHARS = 800;

interface WorkerRow {
  workspace_id: string;
  source_id: string;
  display_name: string;
}

/**
 * Собирает список людей, с которыми пользователь делит доски, и описания этих
 * досок.
 *
 * Любая ошибка БД даёт пустой список, а не исключение: событие должно
 * создаваться и без участников — иначе сбой одного запроса ломал бы /event
 * целиком.
 */
export async function loadEventRoster(profileId: string): Promise<EventRoster> {
  const empty: EventRoster = { people: [], contexts: [] };

  const { data: myWorkers, error: myError } = await supabase
    .from('workers')
    .select('workspace_id')
    .eq('source_id', profileId)
    .eq('type', 'human')
    .eq('is_active', true);

  if (myError || !myWorkers) {
    console.error('[EventRoster] own workspaces query failed:', myError?.message);
    return empty;
  }

  const workspaceIds = [
    ...new Set((myWorkers as Array<{ workspace_id: string }>).map((w) => w.workspace_id)),
  ];
  if (workspaceIds.length === 0) return empty;

  const { data: coworkers, error: coworkersError } = await supabase
    .from('workers')
    .select('workspace_id, source_id, display_name')
    .in('workspace_id', workspaceIds)
    .eq('type', 'human')
    .eq('is_active', true)
    .neq('source_id', profileId);

  if (coworkersError) {
    console.error('[EventRoster] coworkers query failed:', coworkersError.message);
    return empty;
  }

  // Один человек может быть в нескольких досках — дедуплицируем по профилю.
  const byProfile = new Map<string, WorkerRow>();
  for (const row of (coworkers ?? []) as WorkerRow[]) {
    if (!row.source_id || !row.display_name) continue;
    if (!byProfile.has(row.source_id)) byProfile.set(row.source_id, row);
  }

  const profileIds = [...byProfile.keys()];
  if (profileIds.length === 0) return { people: [], contexts: await loadContexts(workspaceIds) };

  const [profilesRes, connectionsRes] = await Promise.all([
    supabase.from('profiles').select('id, telegram_id').in('id', profileIds),
    supabase
      .from('calendar_connections')
      .select('id, profile_id')
      .in('profile_id', profileIds)
      .eq('is_active', true),
  ]);

  if (profilesRes.error) {
    console.error('[EventRoster] profiles query failed:', profilesRes.error.message);
  }
  if (connectionsRes.error) {
    console.error('[EventRoster] connections query failed:', connectionsRes.error.message);
  }

  const telegramByProfile = new Map<string, number>();
  for (const p of (profilesRes.data ?? []) as Array<{ id: string; telegram_id: number }>) {
    telegramByProfile.set(p.id, Number(p.telegram_id));
  }

  // У человека бывает несколько аккаунтов календаря (миграция 129). Берём
  // первый активный — тот же выбор, что делает findActiveCalendarConnection,
  // но без сортировки по connected_at: здесь важно лишь «подключён ли».
  const connectionByProfile = new Map<string, string>();
  for (const c of (connectionsRes.data ?? []) as Array<{ id: string; profile_id: string }>) {
    if (!connectionByProfile.has(c.profile_id)) {
      connectionByProfile.set(c.profile_id, c.id);
    }
  }

  const people: RosterPerson[] = profileIds
    .map((id) => {
      const row = byProfile.get(id)!;
      return {
        profileId: id,
        displayName: row.display_name,
        telegramId: telegramByProfile.get(id) ?? null,
        connectionId: connectionByProfile.get(id) ?? null,
      };
    })
    .sort((a, b) => a.displayName.localeCompare(b.displayName, 'ru'));

  return { people, contexts: await loadContexts(workspaceIds) };
}

/** Описания досок, где они заполнены. */
async function loadContexts(workspaceIds: string[]): Promise<RosterContext[]> {
  const [settingsRes, workspacesRes] = await Promise.all([
    supabase
      .from('workspace_settings')
      .select('workspace_id, workspace_context')
      .in('workspace_id', workspaceIds)
      .not('workspace_context', 'is', null),
    supabase.from('workspaces').select('id, name').in('id', workspaceIds),
  ]);

  if (settingsRes.error) {
    console.error('[EventRoster] workspace_context query failed:', settingsRes.error.message);
    return [];
  }

  const nameById = new Map<string, string>();
  for (const w of (workspacesRes.data ?? []) as Array<{ id: string; name: string }>) {
    nameById.set(w.id, w.name);
  }

  const contexts: RosterContext[] = [];
  for (const row of (settingsRes.data ?? []) as Array<{
    workspace_id: string;
    workspace_context: string | null;
  }>) {
    const context = (row.workspace_context ?? '').trim();
    if (!context) continue;
    contexts.push({
      workspaceName: nameById.get(row.workspace_id) ?? 'Доска',
      context:
        context.length > MAX_CONTEXT_CHARS
          ? `${context.slice(0, MAX_CONTEXT_CHARS - 1)}…`
          : context,
    });
  }

  return contexts;
}
